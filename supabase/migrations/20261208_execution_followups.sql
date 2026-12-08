-- 2026-12-08 · Execution follow-ups after the first all-in R1 buy
--
-- 1. Run lock for ef_execute_orders. The executor is started by the pipeline chain, by the retry cron and by hand; two
--    overlapping runs could each read the same pending intent and place an order for it. A row lock with an expiry
--    (advisory locks do not survive across PostgREST calls) lets the second run exit immediately; a crashed run frees
--    itself when the TTL lapses.
-- 2. Retry cron every minute (was every 10). The USDPC maker's bids and VALR's BTC/USDT top-of-book come back in small
--    amounts at unknown times; one attempt per 10 minutes took 62 minutes to buy customer 49's last 0.86 BTC. The cron
--    asks the executor to answer immediately and work in the background, so pg_net's 30 s timeout is never hit.
--    Pending BTC SELL remainders are now retried too (large sells are sliced like large buys).
-- 3. lthpvr_std_dca_roll unscheduled: ef_std_dca_roll has returned 503 BOOT_ERROR every day (it imports a helper that
--    no longer exists and queries tables through an invalid name); lth_pvr.std_dca_ledger is empty and the Std DCA
--    benchmark rows in std_dca_balances_daily are written by ef_post_ledger_and_balances / carry_forward_daily_balances.
-- 4. usdpc_prices_daily keeps the raw daily observation next to the valuation price. price_usd (what NAV uses) becomes
--    the median of the last 7 observations, so one stray print no longer moves every USDPC holder's NAV by ~1 %.

-- ── 1. run locks ─────────────────────────────────────────────────────────────────────────────────────────
create table if not exists lth_pvr.run_locks (
  lock_name   text primary key,
  holder      text not null,
  acquired_at timestamptz not null default now(),
  expires_at  timestamptz not null
);
alter table lth_pvr.run_locks enable row level security;
drop policy if exists admin_read_all on lth_pvr.run_locks;
create policy admin_read_all on lth_pvr.run_locks for select to authenticated using (public.is_any_org_admin());
revoke all on lth_pvr.run_locks from anon, authenticated;
grant select on lth_pvr.run_locks to authenticated;
grant select, insert, update, delete on lth_pvr.run_locks to service_role;

create or replace function lth_pvr.try_run_lock(p_name text, p_holder text, p_ttl_seconds integer default 150)
returns boolean
language plpgsql
security invoker
set search_path = lth_pvr, public, extensions
as $$
declare
  v_got boolean;
begin
  insert into lth_pvr.run_locks as l (lock_name, holder, acquired_at, expires_at)
  values (p_name, p_holder, now(), now() + make_interval(secs => greatest(p_ttl_seconds, 1)))
  on conflict (lock_name) do update
    set holder = excluded.holder, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at
    where l.expires_at <= now() or l.holder = excluded.holder
  returning true into v_got;
  return coalesce(v_got, false);
end $$;

create or replace function lth_pvr.release_run_lock(p_name text, p_holder text)
returns void
language sql
security invoker
set search_path = lth_pvr, public, extensions
as $$
  delete from lth_pvr.run_locks where lock_name = p_name and holder = p_holder;
$$;

revoke execute on function lth_pvr.try_run_lock(text, text, integer) from public, anon, authenticated;
revoke execute on function lth_pvr.release_run_lock(text, text) from public, anon, authenticated;
grant execute on function lth_pvr.try_run_lock(text, text, integer) to service_role;
grant execute on function lth_pvr.release_run_lock(text, text) to service_role;

-- ── 2. retry cron: every minute, background mode, BTC sells included ─────────────────────────────────────
create or replace function lth_pvr.retry_pending_usdpc_conversions()
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'lth_pvr', 'public'
as $function$
declare
  v_n     int;
  v_open  int;
  v_hour  int := extract(hour from now() at time zone 'UTC')::int;
  v_acts  text[] := '{}';
begin
  select count(*) into v_n
    from lth_pvr.order_intents
   where trade_date >= current_date - 1
     and status = 'pending'
     and (reason = 'usdpc_prebuy_convert' or (pair = 'USDPC/USDT' and side = 'SELL') or pair = 'BTC/USDT');
  if v_n > 0 then
    -- background: the executor answers 202 at once and keeps working (a staged run can take > 30 s)
    perform lth_pvr.call_edge('ef_execute_orders', '{"background": true}'::jsonb);
    v_acts := array_append(v_acts, 'execute_orders');
  end if;

  -- Outside the lth_poll_orders_* hours (03–16 UTC) take over polling while anything is open.
  if v_hour < 3 or v_hour > 16 then
    select count(*) into v_open from lth_pvr.exchange_orders where status = 'submitted';
    if v_open > 0 then
      perform lth_pvr.call_edge('ef_poll_orders', '{}'::jsonb);
      v_acts := array_append(v_acts, 'poll_orders');
    end if;
  end if;

  return jsonb_build_object('actions', to_jsonb(v_acts), 'pending_intents', v_n, 'utc_hour', v_hour);
end $function$;

select cron.alter_job((select jobid from cron.job where jobname = 'usdpc_conversion_retry'), schedule := '* * * * *');

-- ── 3. dead legacy cron ──────────────────────────────────────────────────────────────────────────────────
select cron.unschedule(jobid) from cron.job where jobname = 'lthpvr_std_dca_roll';

-- ── 4. USDPC daily price: raw observation + smoothed valuation ───────────────────────────────────────────
alter table lth_pvr.usdpc_prices_daily
  add column if not exists raw_price_usd numeric,
  add column if not exists bid_usd numeric,
  add column if not exists ask_usd numeric,
  add column if not exists last_usd numeric,
  add column if not exists basis text;

comment on column lth_pvr.usdpc_prices_daily.price_usd is 'Valuation price used for NAV: median of the last 7 daily observations (raw_price_usd) since 2026-12-08; the raw last-trade print before that.';
comment on column lth_pvr.usdpc_prices_daily.raw_price_usd is 'The day''s single observation: bid/ask mid when the quote is two-sided and tight, otherwise the last trade.';
comment on column lth_pvr.usdpc_prices_daily.basis is 'How raw_price_usd was observed: mid | last | carry_forward.';

-- history: every stored price so far WAS the raw last-trade print
update lth_pvr.usdpc_prices_daily
   set raw_price_usd = price_usd, last_usd = price_usd, basis = case when source = 'carry_forward' then 'carry_forward' else 'last' end
 where raw_price_usd is null;
