-- 2026-12-04: pg_net default timeout (5 000 ms) is too tight for the :00 / :30 cron bursts.
--
-- pg_net_failure_watch (20261201) showed 2–5 "Timeout of 5000 ms reached … DNS time: 5000 ms" failures per hour,
-- ALL at minute :00 or :30 — the two instants when 7–8 cron jobs call net.http_post at once. A dropped UDP DNS
-- packet in that burst costs the glibc resolver its 5 s retry, which is exactly pg_net's default timeout, so the
-- request dies before it is even sent (deposit scan, VALR sync, pipeline guard, triage agent … skipped that slot).
-- Every direct-http_post cron uses named arguments, so the fix is mechanical: add timeout_milliseconds := 30000
-- (same budget lth_pvr.call_edge already uses). Jobs that already set a timeout are left alone.

do $$
declare r record;
begin
  for r in
    select jobid, schedule, command
      from cron.job
     where command ~* 'net\.http_post\s*\('
       and command !~* 'timeout_milliseconds'
  loop
    perform cron.alter_job(
      job_id   => r.jobid,
      schedule => r.schedule,
      command  => regexp_replace(r.command, 'net\.http_post\s*\(', 'net.http_post( timeout_milliseconds := 30000, ', 'gi')
    );
  end loop;
end $$;
