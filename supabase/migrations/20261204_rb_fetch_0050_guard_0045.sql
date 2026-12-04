-- 2026-12-04: RB publishes the previous day's metrics between ~00:30 and ~01:00 UTC.
-- 21-day guard-log sample: the 00:30 attempt had data on 17 days; on 4 days (14, 15, 30 Nov, 2 Dec) it returned
-- null/zero (→ ef_fetch_rb_bands "RB API returned null/zero" warn) and the 01:00 retry succeeded; 01:00 has never
-- failed. Move the first attempt out of the jitter: primary cron 00:32 → 00:50, guard skip-window < 00:25 → < 00:45.
-- The trade window opens at 03:00 UTC, so the pipeline chain still starts ~2 h early.
-- Also gives the guard's net.http_post the same 30 s budget as the other crons (20261204_cron_http_post_timeout_30s).

select cron.alter_job(job_id => jobid, schedule => '50 0 * * *') from cron.job where jobname = 'lthpvr_rb_fetch';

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
  -- RB publishes yesterday's metrics between ~00:30 and ~01:00 UTC; calling earlier only produces a null-metrics warning.
  if v_utc_time < time '00:45' then
    insert into lth_pvr.rb_bands_guard_log(did_call, status, details)
    values (false, 200, jsonb_build_object('info', 'before RB publish window (00:45 UTC) - skipped', 'target_date', v_target_date));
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
    body := jsonb_build_object('guard', true, 'org_id', v_org),
    timeout_milliseconds := 30000
  );

  insert into lth_pvr.rb_bands_guard_log(did_call, status, details)
  values (true, 200, jsonb_build_object('request_id', v_request_id, 'target_date', v_target_date));

exception
  when others then
    insert into lth_pvr.rb_bands_guard_log(did_call, status, details)
    values (true, 599, jsonb_build_object('error', sqlstate, 'msg', sqlerrm, 'target_date', v_target_date));
end;
$function$;
