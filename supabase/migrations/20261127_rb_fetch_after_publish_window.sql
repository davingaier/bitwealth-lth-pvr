-- 2026-11-27 — RB bands: stop the nightly "RB API returned null/zero" warning.
--
-- Research Bitcoin publishes the previous UTC day's metrics at ~00:30 UTC (rb_bands_daily.fetched_at is 00:30:05-06
-- every day). The 00:00 run of the */30 guard and the 00:20 primary fetch therefore always see nulls and raised an
-- ef_fetch_rb_bands warn (23 occurrences since 2026-11-09); the 00:30 guard run then succeeded. Changes:
--   * primary fetch moves 00:20 → 00:32 UTC;
--   * the guard skips its 00:00 run (RB cannot have published yet) — first attempt 00:30, then every 30 min.
-- The pipeline chain (ef_fetch_rb_bands → ef_resume_pipeline) is unchanged; the 00:10 resume_pipeline_morning run
-- still finds no bands and simply waits for the chain, as before.

create or replace function lth_pvr.ensure_rb_bands_today()
 returns void
 language plpgsql
 security definer
 set search_path to 'lth_pvr', 'public', 'extensions'
as $function$
declare
  v_exists      boolean;
  v_target_date date := (now() at time zone 'UTC')::date - interval '1 day';
  v_utc_time    time := (now() at time zone 'UTC')::time;

  v_org   uuid := 'b0a77009-03b9-44a1-ae1d-34f157d44a8b';
  v_mode  text := 'static';

  v_request_id  bigint;
  v_service_key text;
begin
  -- RB publishes yesterday's metrics at ~00:30 UTC; calling earlier only produces a null-metrics warning.
  if v_utc_time < time '00:25' then
    insert into lth_pvr.rb_bands_guard_log(did_call, status, details)
    values (false, 200, jsonb_build_object('info', 'before RB publish window (00:30 UTC) - skipped', 'target_date', v_target_date));
    return;
  end if;

  select decrypted_secret into v_service_key
  from vault.decrypted_secrets
  where name = 'Secret Key';

  if v_service_key is null then
    raise exception 'Secret Key not found in vault';
  end if;

  select exists (
    select 1 from lth_pvr.rb_bands_daily
    where date = v_target_date and mode = v_mode and org_id = v_org
  ) into v_exists;

  if v_exists then
    insert into lth_pvr.rb_bands_guard_log(did_call, status, details)
    values (false, 200, jsonb_build_object('info','row present','target_date', v_target_date));
    return;
  end if;

  v_request_id := net.http_post(
    url := 'https://wqnmxpooabmedvtackji.supabase.co/functions/v1/ef_fetch_rb_bands',
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_service_key),
    body := jsonb_build_object('guard', true, 'org_id', v_org)
  );

  insert into lth_pvr.rb_bands_guard_log(did_call, status, details)
  values (true, 200, jsonb_build_object('request_id', v_request_id, 'target_date', v_target_date));

exception
  when others then
    insert into lth_pvr.rb_bands_guard_log(did_call, status, details)
    values (true, 599, jsonb_build_object('error', sqlstate, 'msg', sqlerrm, 'target_date', v_target_date));
end;
$function$;

select cron.alter_job(job_id := (select jobid from cron.job where jobname = 'lthpvr_rb_fetch'), schedule := '32 0 * * *');
