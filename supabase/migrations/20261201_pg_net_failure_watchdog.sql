-- 2026-12-01: pg_net transport-failure watchdog.
--
-- Background: vault secret ef_base_url carried a host typo (wqMNxpoo… instead of wqNMxpoo…) since it was
-- created on 2025-11-01. It was harmless until 20261112_retire_app_secrets_vault_call_edge made Vault the
-- preferred source for lth_pvr.call_edge — from then every call_edge dispatch (RB fetch, on-chain PVR,
-- Std-DCA roll, withdrawal queue, hourly USDPC sweep, VALR sync, security-alert mailer, fee close …)
-- failed with pg_net "Couldn't resolve host name" and nobody noticed for 19 days because call_edge is
-- fire-and-forget and the guard crons (direct net.http_post) kept the pipeline data current.
-- The secret was corrected via vault.update_secret on 2026-12-01 06:11 UTC.
--
-- This watchdog turns silent pg_net transport failures (DNS, connect, timeout — status_code IS NULL)
-- into a de-duplicated alert_events row once per UTC day per error class.

create or replace function lth_pvr.watch_pg_net_failures()
returns jsonb
language plpgsql
security definer
set search_path = lth_pvr, public, extensions
as $$
declare
  v_org uuid := (select val::uuid from lth_pvr.settings where key = 'org_id');
  v_rows int := 0;
  v_key text;
  r record;
begin
  for r in
    select regexp_replace(coalesce(left(error_msg, 60), case when timed_out then 'timed out' else 'unknown' end), '\d+(\.\d+)?', 'N', 'g') as err,
           count(*) as n, min(created) as first_at, max(created) as last_at
      from net._http_response
     where created > now() - interval '70 minutes'
       and status_code is null
     group by 1
  loop
    v_key := 'pg_net_transport:' || r.err || ':' || to_char(now() at time zone 'utc', 'YYYY-MM-DD');
    -- No unique index on dedup_key: an existing row for today's key (open or resolved = acknowledged)
    -- is updated if still open; otherwise a new row is raised.
    if exists (select 1 from public.alert_events where dedup_key = v_key) then
      update public.alert_events
         set last_seen_at = r.last_at,
             occurrence_count = occurrence_count + r.n,
             message = format('pg_net could not deliver %s request(s) in the last hour: %s', r.n, r.err),
             context = context || jsonb_build_object('count_last_hour', r.n, 'last_at', r.last_at)
       where dedup_key = v_key and resolved_at is null;
    else
      insert into public.alert_events (component, severity, org_id, message, context, dedup_key, first_seen_at, last_seen_at, occurrence_count)
      values ('pg_net_transport',
              -- 5 s DNS-stall timeouts on the default-timeout crons run at 2–5/h in normal operation (self-heal on the
              -- next schedule) → warn unless they spike; hard failures such as "Couldn't resolve host name" escalate fast.
              case when r.err ilike 'Timeout%' then (case when r.n >= 10 then 'error' else 'warn' end)
                   when r.n >= 3 then 'error' else 'warn' end,
              v_org,
              format('pg_net could not deliver %s request(s) in the last hour: %s', r.n, r.err),
              jsonb_build_object('error', r.err, 'count_last_hour', r.n, 'first_at', r.first_at, 'last_at', r.last_at,
                                 'hint', 'Check vault ef_base_url / cron URLs; lth_pvr.invoker_logs shows the dispatched host.'),
              v_key, r.first_at, r.last_at, r.n);
    end if;
    v_rows := v_rows + 1;
  end loop;
  return jsonb_build_object('error_classes', v_rows);
end $$;

revoke execute on function lth_pvr.watch_pg_net_failures() from public, anon, authenticated;

select cron.unschedule(jobid) from cron.job where jobname = 'pg_net_failure_watch';
select cron.schedule('pg_net_failure_watch', '7 * * * *', $$select lth_pvr.watch_pg_net_failures();$$);
