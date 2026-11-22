-- 2026-11-22 — STH_CB fill convention → same-day close (execution_lag_days = 0) + live rules panel column.
--
-- Why: the simulator filled at the NEXT-day close (lag=1). Live orders fill ~03:30 UTC on D+1, i.e. ~3.5 h after
-- the signal close — the same-day close is the closest daily-bar proxy (2026-11-13: live $71,103 vs signal close
-- $71,460 vs next-day close $68,314). The signals themselves are unchanged (same 66 trades); only fill prices move.
-- Decision + quantification: SDD v0.6.220 / v0.6.221.

-- 1) Tracker configs follow the new convention; new configs default to it.
alter table sth_cb.tracker_config alter column execution_lag_days set default 0;
update sth_cb.tracker_config set execution_lag_days = 0 where execution_lag_days <> 0;

-- 2) Back-tester default (Admin UI sends the value explicitly; public runs are fixed below).
alter table sth_cb_bt.bt_params alter column execution_lag_days set default 0;

-- 3) Live "rules & distances" snapshot written by ef_sth_cb_tracker on the latest row only.
alter table sth_cb.tracker_daily add column if not exists rules_snapshot jsonb;
comment on column sth_cb.tracker_daily.rules_snapshot is
  'Latest-row only: every enabled rule with its parameters, live input values, distance to trigger and gate status (built by _shared/sth_cb_rules_panel.ts). NULL on historical rows.';

-- 4) Public website back-test runs: same-day fill (was hard-coded 1).
CREATE OR REPLACE FUNCTION public.create_public_sth_cb_backtest_run(p_email text, p_start_date date, p_end_date date, p_upfront_usdt numeric, p_monthly_usdt numeric, p_usdpc_enabled boolean DEFAULT false, p_usdpc_apy_percent numeric DEFAULT 10, p_usdpc_conversion_fee_percent numeric DEFAULT 0.1)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'sth_cb', 'sth_cb_bt'
AS $function$
DECLARE
    v_request_id UUID;
    v_bt_run_id  UUID;
    v_remaining  INTEGER;
    v_org_id     UUID;
    v_extras     JSONB;
BEGIN
    IF p_email !~ '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$' THEN
        RETURN json_build_object('success', false, 'error', 'Invalid email format');
    END IF;

    IF NOT public.check_backtest_rate_limit(LOWER(TRIM(p_email))) THEN
        RETURN json_build_object(
            'success',   false,
            'error',     'Rate limit exceeded. Maximum 10 back-tests per day per email.',
            'remaining', 0
        );
    END IF;

    IF p_start_date >= p_end_date THEN
        RETURN json_build_object('success', false, 'error', 'End date must be after start date');
    END IF;
    IF p_end_date > CURRENT_DATE THEN
        RETURN json_build_object('success', false, 'error', 'End date cannot be in the future');
    END IF;
    IF p_upfront_usdt < 0 OR p_monthly_usdt < 0 THEN
        RETURN json_build_object('success', false, 'error', 'Investment amounts must be positive');
    END IF;
    IF p_upfront_usdt = 0 AND p_monthly_usdt = 0 THEN
        RETURN json_build_object('success', false, 'error', 'At least one investment amount must be greater than zero');
    END IF;

    BEGIN
        v_org_id := current_setting('app.org_id', true)::UUID;
    EXCEPTION WHEN OTHERS THEN
        v_org_id := NULL;
    END;
    IF v_org_id IS NULL THEN
        SELECT id INTO v_org_id FROM public.organizations ORDER BY created_at LIMIT 1;
    END IF;

    SELECT extras INTO v_extras
    FROM sth_cb.tracker_config
    WHERE org_id = v_org_id AND tracker_key = 'hybrid_v2_2' AND COALESCE(is_active, true)
    LIMIT 1;
    IF v_extras IS NULL THEN
        RETURN json_build_object('success', false, 'error', 'Strategy configuration unavailable. Please try again later.');
    END IF;

    INSERT INTO public.backtest_requests (
        email, start_date, end_date, upfront_usdt, monthly_usdt, status, strategy_code
    ) VALUES (
        LOWER(TRIM(p_email)), p_start_date, p_end_date, p_upfront_usdt, p_monthly_usdt, 'pending', 'sth_cb'
    ) RETURNING id INTO v_request_id;

    INSERT INTO sth_cb_bt.bt_runs (org_id, status, label)
    VALUES (v_org_id, 'running', 'public website · ' || LOWER(TRIM(p_email)))
    RETURNING bt_run_id INTO v_bt_run_id;

    UPDATE public.backtest_requests
    SET bt_run_id = v_bt_run_id, status = 'running', updated_at = NOW()
    WHERE id = v_request_id;

    INSERT INTO sth_cb_bt.bt_params (
        bt_run_id, start_date, end_date,
        upfront_contrib_usdt, monthly_contrib_usdt,
        maker_bps_trade, maker_bps_contrib,
        fee_plan, management_fee_pct, performance_fee_pct, platform_fee_pct,
        usdpc_enabled, usdpc_apy_percent, usdpc_conversion_fee_percent,
        execution_lag_days, extras
    ) VALUES (
        v_bt_run_id, p_start_date, p_end_date,
        p_upfront_usdt, p_monthly_usdt,
        8.0, 18.0,
        'management', 0.01, 0.10, 0,
        COALESCE(p_usdpc_enabled, false),
        COALESCE(p_usdpc_apy_percent, 10),
        COALESCE(p_usdpc_conversion_fee_percent, 0.1),
        0, v_extras
    );

    v_remaining := public.get_remaining_backtest_requests(LOWER(TRIM(p_email)));

    RETURN json_build_object(
        'success',    true,
        'request_id', v_request_id,
        'bt_run_id',  v_bt_run_id,
        'remaining',  v_remaining,
        'message',    'Back-test queued successfully. Results will be available shortly.'
    );
END;
$function$;

notify pgrst, 'reload schema';
