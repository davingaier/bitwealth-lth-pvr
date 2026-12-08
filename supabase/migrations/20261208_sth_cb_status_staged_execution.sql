-- 2026-12-08: STH_CB pipeline status must not say "complete" while a client's BUY is still executing in stages.
--
-- R1 capitulation buy of 2026-12-08: customers 999 and 65 filled, customer 49 was 30 % filled with 65,409 USDPC
-- waiting for bids on VALR — yet the Admin UI showed "Pipeline complete – ledger posted", 49 as "Settled", and the
-- Convert light red ("failed") for a conversion that was merely waiting (and for 65 because of rejected sweeps).
--
--   sth_cb.get_pipeline_status          + execution_pending {customers, usdpc, btc}; steps.orders / steps.ledger are
--                                         false and `reason` says "In progress – …" while anything is pending.
--                                         (Consumers of `steps`: Admin UI and sth_cb.ensure_pipeline_today, which only
--                                         reads decisions / tracker / can_run — unchanged.)
--   sth_cb.get_customer_pipeline_status + per client: Execute / Settle amber "staged / partly settled", Convert amber
--                                         "waiting for bids" (red only for a genuinely failed pre-buy conversion),
--                                         subtitle "Partially executed · 30% of the BTC order bought · … USDPC waiting".
-- Both are CREATE OR REPLACE of the existing definitions (same signature, owner, grants, guards).

CREATE OR REPLACE FUNCTION sth_cb.get_pipeline_status(p_org_id uuid, p_trade_date date DEFAULT NULL)
 RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
 SET search_path TO 'sth_cb', 'lth_pvr', 'public'
AS $$
DECLARE
  v_trade_date   date := COALESCE(p_trade_date, (now() AT TIME ZONE 'UTC')::date);
  v_signal_date  date;
  v_current_date date := (now() AT TIME ZONE 'UTC')::date;
  v_window_valid boolean;
  v_live         integer;
  v_keys         text[];
  v_tracker      boolean;
  v_onchain      boolean;
  v_decisions    integer;
  v_actionable   integer;
  v_intents      boolean;
  v_orders       boolean;
  v_ledger       boolean;
  v_signal       jsonb;
  v_pend_cust    integer;
  v_pend_usdpc   numeric;
  v_pend_btc     numeric;
BEGIN
  v_signal_date  := v_trade_date - 1;
  v_window_valid := v_current_date <= v_trade_date;

  SELECT count(*), COALESCE(array_agg(DISTINCT COALESCE(cs.config_key,'hybrid_v2_2')), ARRAY['hybrid_v2_2'])
    INTO v_live, v_keys
  FROM public.customer_strategies cs
  JOIN public.customer_details cd ON cd.customer_id = cs.customer_id
  WHERE cs.org_id = p_org_id AND cs.strategy_code = 'STH_CB' AND cs.live_enabled AND cs.status = 'active'
    AND cd.registration_status = 'active';

  SELECT EXISTS (SELECT 1 FROM lth_pvr.onchain_pvr_daily WHERE org_id = p_org_id AND date = v_signal_date) INTO v_onchain;
  SELECT bool_and(EXISTS (SELECT 1 FROM sth_cb.tracker_daily t WHERE t.org_id = p_org_id AND t.tracker_key = k AND t.date = v_signal_date))
    INTO v_tracker FROM unnest(v_keys) k;

  SELECT jsonb_build_object('config_key', t.tracker_key, 'date', t.date, 'position_state', t.position_state,
           'signal_in_market', t.signal_in_market, 'signal_target_alloc', t.signal_target_alloc,
           'signal_rule', t.signal_rule, 'signal_note', t.signal_note, 'price_usd', t.price_usd,
           'sth_cost_basis_usd', t.sth_cost_basis_usd, 'price_to_cb_ratio', t.price_to_cb_ratio)
    INTO v_signal
  FROM sth_cb.tracker_daily t
  WHERE t.org_id = p_org_id AND t.tracker_key = v_keys[1]
  ORDER BY t.date DESC LIMIT 1;

  SELECT count(*), count(*) FILTER (WHERE action <> 'HOLD') INTO v_decisions, v_actionable
  FROM sth_cb.decisions_daily WHERE org_id = p_org_id AND trade_date = v_trade_date;

  SELECT EXISTS (
    SELECT 1 FROM lth_pvr.order_intents oi
    JOIN sth_cb.decisions_daily d ON d.org_id = oi.org_id AND d.customer_id = oi.customer_id AND d.trade_date = oi.trade_date
    WHERE oi.org_id = p_org_id AND oi.trade_date = v_trade_date AND d.action <> 'HOLD' AND oi.pair <> 'USDPC/USDT'
  ) INTO v_intents;

  SELECT EXISTS (
    SELECT 1 FROM lth_pvr.exchange_orders eo
    JOIN lth_pvr.order_intents oi ON oi.intent_id = eo.intent_id
    JOIN sth_cb.decisions_daily d ON d.org_id = oi.org_id AND d.customer_id = oi.customer_id AND d.trade_date = oi.trade_date
    WHERE eo.org_id = p_org_id AND oi.trade_date = v_trade_date AND eo.pair <> 'USDPC/USDT'
  ) INTO v_orders;

  SELECT EXISTS (
    SELECT 1 FROM lth_pvr.ledger_lines l
    JOIN sth_cb.decisions_daily d ON d.org_id = l.org_id AND d.customer_id = l.customer_id AND d.trade_date = l.trade_date
    WHERE l.org_id = p_org_id AND l.trade_date = v_trade_date AND l.kind IN ('buy','sell')
  ) INTO v_ledger;

  -- 2026-12-08: clients whose BUY is still executing in stages (funding USDPC not yet converted / BTC not yet bought).
  SELECT count(DISTINCT oi.customer_id),
         COALESCE(sum(oi.amount) FILTER (WHERE oi.pair = 'USDPC/USDT'), 0),
         COALESCE(sum(oi.amount) FILTER (WHERE oi.pair = 'BTC/USDT'), 0)
    INTO v_pend_cust, v_pend_usdpc, v_pend_btc
  FROM lth_pvr.order_intents oi
  JOIN sth_cb.decisions_daily d ON d.org_id = oi.org_id AND d.customer_id = oi.customer_id AND d.trade_date = oi.trade_date
  WHERE oi.org_id = p_org_id AND oi.trade_date = v_trade_date AND oi.status = 'pending' AND d.action <> 'HOLD'
    AND (oi.reason = 'usdpc_prebuy_convert' OR oi.pair = 'BTC/USDT');

  RETURN jsonb_build_object(
    'strategy',        'STH_CB',
    'trade_date',      v_trade_date,
    'signal_date',     v_signal_date,
    'current_date',    v_current_date,
    'window_valid',    v_window_valid,
    'live_customers',  v_live,
    'config_keys',     to_jsonb(v_keys),
    'signal',          v_signal,
    'steps', jsonb_build_object(
      'onchain',   v_onchain,
      'tracker',   COALESCE(v_tracker, false),
      'decisions', v_decisions > 0,
      'intents',   CASE WHEN v_decisions > 0 AND v_actionable = 0 THEN true ELSE v_intents END,
      'orders',    CASE WHEN v_decisions > 0 AND v_actionable = 0 THEN true ELSE v_orders AND v_pend_cust = 0 END,
      'ledger',    CASE WHEN v_decisions > 0 AND v_actionable = 0 THEN true ELSE v_ledger AND v_pend_cust = 0 END
    ),
    'execution_pending', jsonb_build_object('customers', v_pend_cust, 'usdpc', v_pend_usdpc, 'btc', v_pend_btc),
    'decisions_count',  v_decisions,
    'actionable_count', v_actionable,
    'can_run',  COALESCE(v_tracker, false) AND v_window_valid AND v_live > 0 AND v_decisions = 0,
    'reason', CASE
      WHEN v_live = 0 THEN 'No live STH CB clients'
      WHEN NOT COALESCE(v_tracker, false) THEN format('Tracker has no row for %s yet (on-chain fetch 02:00 UTC)', v_signal_date)
      WHEN v_decisions > 0 AND v_actionable = 0 THEN 'Complete – all clients on target (HOLD)'
      WHEN v_pend_cust > 0 THEN format('In progress – %s client(s) partially executed: %s USDPC still to convert, %s BTC still to buy (waiting for bids on VALR; retry every 10 min)',
                                       v_pend_cust, to_char(v_pend_usdpc, 'FM999G999G990D00'), to_char(v_pend_btc, 'FM990D00000000'))
      WHEN v_ledger THEN 'Complete – ledger posted'
      WHEN v_decisions > 0 THEN 'Decisions written – orders in progress'
      WHEN NOT v_window_valid THEN 'Trade window expired'
      ELSE 'Ready to run'
    END
  );
END $$;

CREATE OR REPLACE FUNCTION sth_cb.get_customer_pipeline_status(p_org_id uuid, p_date date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'sth_cb', 'lth_pvr', 'public'
AS $function$
DECLARE
  v_now         timestamptz := now();
  v_today       date := (v_now AT TIME ZONE 'UTC')::date;
  v_is_today    boolean := (p_date = v_today);
  v_signal_date date := p_date - 1;
  v_minutes     int := EXTRACT(EPOCH FROM ((v_now AT TIME ZONE 'UTC') - p_date::timestamp)) / 60;
  v_trk         record;
  v_dec_n       int;
  v_trk_status  text; v_trk_label text;
  v_dec_status  text; v_dec_label text;
  v_customers   jsonb;
BEGIN
  PERFORM public.assert_org_admin();
  SELECT t.date, t.computed_at, t.signal_in_market, t.signal_target_alloc, t.signal_rule, t.price_usd
    INTO v_trk
  FROM sth_cb.tracker_daily t
  WHERE t.org_id = p_org_id AND t.tracker_key = 'hybrid_v2_2' AND t.date = v_signal_date
  LIMIT 1;

  IF v_trk.date IS NOT NULL THEN
    v_trk_status := 'complete';
    v_trk_label  := format('Signal %s: %s · %s', to_char(v_signal_date,'YYYY-MM-DD'),
                    CASE WHEN v_trk.signal_in_market THEN format('in market, target %s%% BTC', round(COALESCE(v_trk.signal_target_alloc,1)*100)) ELSE 'in cash' END,
                    COALESCE(v_trk.signal_rule,'Hold'));
  ELSIF v_is_today AND v_minutes < 120 THEN
    v_trk_status := 'not_started'; v_trk_label := 'Scheduled 02:00 UTC (on-chain fetch + tracker)';
  ELSIF v_is_today AND v_minutes < 150 THEN
    v_trk_status := 'in_progress'; v_trk_label := 'Rebuilding tracker…';
  ELSE
    v_trk_status := 'failed'; v_trk_label := 'Tracker row missing for ' || to_char(v_signal_date,'YYYY-MM-DD');
  END IF;

  SELECT count(*) INTO v_dec_n FROM sth_cb.decisions_daily WHERE org_id = p_org_id AND trade_date = p_date;
  IF v_dec_n > 0 THEN
    v_dec_status := 'complete'; v_dec_label := v_dec_n || ' decisions generated';
  ELSIF v_trk_status <> 'complete' THEN
    v_dec_status := 'not_started'; v_dec_label := 'Waiting on tracker';
  ELSIF v_is_today AND v_minutes < 125 THEN
    v_dec_status := 'not_started'; v_dec_label := 'Scheduled ~02:05 UTC';
  ELSIF v_is_today AND v_minutes < 150 THEN
    v_dec_status := 'in_progress'; v_dec_label := 'Generating decisions…';
  ELSE
    v_dec_status := 'failed'; v_dec_label := 'Decisions not generated';
  END IF;

  WITH active_customers AS (
    SELECT cd.customer_id,
           TRIM(COALESCE(cd.first_names,'')||' '||COALESCE(cd.last_name,'')) AS customer_name,
           cd.registration_status, ea.label AS account_label, cs.join_policy, cs.config_key, cs.live_enabled
    FROM public.customer_details cd
    JOIN public.customer_strategies cs ON cs.customer_id = cd.customer_id AND cs.org_id = p_org_id AND cs.status = 'active' AND cs.strategy_code = 'STH_CB'
    LEFT JOIN public.exchange_accounts ea ON ea.exchange_account_id = cs.exchange_account_id AND ea.org_id = p_org_id
    WHERE cd.org_id = p_org_id
  ),
  cust_decision AS (
    SELECT customer_id, action, amount_pct, rule, note, current_alloc, target_alloc
    FROM sth_cb.decisions_daily WHERE org_id = p_org_id AND trade_date = p_date
  ),
  cust_intent AS (
    SELECT DISTINCT ON (customer_id) customer_id, intent_id, status, side, pair, amount, limit_price, created_at, reason
    FROM lth_pvr.order_intents
    WHERE org_id = p_org_id AND trade_date = p_date AND pair <> 'USDPC/USDT'
    ORDER BY customer_id, created_at DESC
  ),
  cust_skip_alert AS (
    SELECT DISTINCT ON ((context->>'customer_id')::bigint) (context->>'customer_id')::bigint AS customer_id, message
    FROM public.alert_events
    WHERE component = 'ef_create_order_intents' AND (context->>'trade_date')::date = p_date AND context ? 'customer_id'
    ORDER BY (context->>'customer_id')::bigint, created_at DESC
  ),
  cust_order AS (
    SELECT DISTINCT ON (oi.customer_id) oi.customer_id, eo.exchange_order_id, eo.status, eo.side, eo.pair, eo.qty, eo.price, eo.submitted_at, eo.updated_at
    FROM lth_pvr.exchange_orders eo JOIN lth_pvr.order_intents oi ON oi.intent_id = eo.intent_id
    WHERE eo.org_id = p_org_id AND oi.trade_date = p_date AND eo.pair <> 'USDPC/USDT'
    ORDER BY oi.customer_id, eo.submitted_at DESC
  ),
  cust_convert AS (
    SELECT oi.customer_id,
           count(DISTINCT oi.intent_id) AS n_intents,
           count(DISTINCT oi.intent_id) FILTER (WHERE oi.status IN ('failed','rejected','cancelled','error')) AS n_failed_intents,
           count(DISTINCT eo.exchange_order_id) FILTER (WHERE upper(coalesce(eo.status,'')) IN ('FILLED','COMPLETED')) AS n_filled_orders,
           count(DISTINCT eo.exchange_order_id) FILTER (WHERE upper(coalesce(eo.status,'')) IN ('CANCELLED','REJECTED','FAILED','ERROR')) AS n_failed_orders,
           count(DISTINCT oi.intent_id) FILTER (WHERE oi.reason = 'usdpc_prebuy_convert') AS n_prebuy,
           count(DISTINCT oi.intent_id) FILTER (WHERE oi.reason = 'usdpc_prebuy_convert' AND oi.status = 'pending') AS n_prebuy_pending,
           count(DISTINCT oi.intent_id) FILTER (WHERE oi.reason = 'usdpc_prebuy_convert' AND oi.status IN ('failed','rejected','cancelled','error')) AS n_prebuy_failed,
           count(DISTINCT oi.intent_id) FILTER (WHERE oi.reason = 'usdpc_sweep' AND oi.status IN ('failed','rejected','cancelled','error')) AS n_sweep_failed,
           bool_or(oi.reason = 'usdpc_prebuy_convert') AS has_prebuy,
           bool_or(oi.reason = 'usdpc_sweep') AS has_sweep,
           max(coalesce(eo.updated_at, eo.submitted_at, oi.created_at)) AS last_at
    FROM lth_pvr.order_intents oi
    LEFT JOIN lth_pvr.exchange_orders eo ON eo.intent_id = oi.intent_id AND eo.org_id = p_org_id
    WHERE oi.org_id = p_org_id AND oi.trade_date = p_date AND oi.pair = 'USDPC/USDT'
    GROUP BY oi.customer_id
  ),
  -- 2026-12-08: staged execution — what is still pending for the customer, and how much BTC has been bought so far
  cust_pending AS (
    SELECT oi.customer_id,
           COALESCE(sum(oi.amount) FILTER (WHERE oi.reason = 'usdpc_prebuy_convert'), 0) AS usdpc_left,
           COALESCE(sum(oi.amount) FILTER (WHERE oi.pair = 'BTC/USDT'), 0) AS btc_left
    FROM lth_pvr.order_intents oi
    WHERE oi.org_id = p_org_id AND oi.trade_date = p_date AND oi.status = 'pending'
      AND (oi.reason = 'usdpc_prebuy_convert' OR oi.pair = 'BTC/USDT')
    GROUP BY oi.customer_id
  ),
  cust_fills AS (
    SELECT oi.customer_id, COALESCE(sum(f.qty), 0) AS btc_done
    FROM lth_pvr.order_fills f
    JOIN lth_pvr.exchange_orders eo ON eo.exchange_order_id = f.exchange_order_id
    JOIN lth_pvr.order_intents oi ON oi.intent_id = eo.intent_id
    WHERE eo.org_id = p_org_id AND oi.trade_date = p_date AND eo.pair = 'BTC/USDT'
    GROUP BY oi.customer_id
  ),
  cust_settle AS (
    SELECT customer_id, bool_or(kind IN ('buy','sell','trade')) AS posted, max(created_at) AS posted_at, sum(amount_btc) AS btc, sum(amount_usdt) AS usdt
    FROM lth_pvr.ledger_lines WHERE org_id = p_org_id AND trade_date = p_date GROUP BY customer_id
  )
  SELECT jsonb_agg(
    jsonb_build_object(
      'customer_id', ac.customer_id,
      'customer_name', ac.customer_name,
      'registration_status', ac.registration_status,
      'account_label', COALESCE(ac.account_label, '') || CASE WHEN ac.live_enabled THEN '' ELSE ' · live disabled' END
                       || CASE WHEN ac.join_policy = 'next_signal' THEN ' · waits for next signal' ELSE '' END,
      'decision', jsonb_build_object(
        'status', CASE WHEN cd.customer_id IS NOT NULL THEN 'complete'
                       WHEN v_dec_status = 'complete' THEN 'na'
                       WHEN v_dec_status = 'failed' THEN 'failed'
                       WHEN v_dec_status = 'in_progress' THEN 'in_progress' ELSE 'not_started' END,
        'action', cd.action,
        'label', CASE
          WHEN cd.action IS NULL AND v_dec_status = 'complete' THEN 'Skipped (not live / inactive)'
          WHEN cd.action IS NULL THEN v_dec_label
          WHEN cd.action = 'HOLD' THEN 'HOLD — ' || COALESCE(cd.rule,'')
          ELSE cd.action || ' ' || round(cd.amount_pct*100,1)::text || '% (' || COALESCE(cd.rule,'') || ')'
        END
      ),
      'intent', CASE
        WHEN cd.action = 'HOLD' THEN jsonb_build_object('status','na','label','No order required (HOLD)')
        WHEN cd.customer_id IS NULL AND v_dec_status = 'complete' THEN jsonb_build_object('status','na','label','—')
        WHEN ci.intent_id IS NOT NULL THEN jsonb_build_object(
          'status', CASE ci.status WHEN 'pending' THEN 'in_progress' WHEN 'submitted' THEN 'complete' WHEN 'filled' THEN 'complete' WHEN 'executed' THEN 'complete' WHEN 'failed' THEN 'failed' WHEN 'rejected' THEN 'failed' WHEN 'cancelled' THEN 'failed' WHEN 'error' THEN 'failed' ELSE 'in_progress' END,
          'label', ci.side||' '||coalesce(ci.amount::text,'')||' '||coalesce(ci.pair,'')||COALESCE(' @ '||ci.limit_price::text,'')||' — '||ci.status)
        WHEN cd.customer_id IS NULL THEN jsonb_build_object('status','not_started','label','Awaiting decision')
        WHEN sa.message IS NOT NULL THEN jsonb_build_object('status','na','label','Skipped — '||sa.message)
        WHEN v_is_today AND v_minutes < 150 THEN jsonb_build_object('status','in_progress','label','Sizing order…')
        ELSE jsonb_build_object('status','failed','label','Order intent missing')
      END,
      'execute', CASE
        WHEN cd.action = 'HOLD' OR (cd.customer_id IS NULL AND v_dec_status = 'complete') THEN jsonb_build_object('status','na','label','—')
        WHEN sa.message IS NOT NULL AND ci.intent_id IS NULL THEN jsonb_build_object('status','na','label','—')
        WHEN cp.btc_left > 0 THEN jsonb_build_object('status','in_progress',
          'label', 'Staged — '||round(COALESCE(cf.btc_done,0),8)::text||' BTC bought, '||round(cp.btc_left,8)::text||' BTC still to buy (waiting for USDPC → USDT)')
        WHEN co.exchange_order_id IS NOT NULL THEN jsonb_build_object(
          'status', CASE upper(coalesce(co.status,'')) WHEN 'PLACED' THEN 'in_progress' WHEN 'PARTIALLY_FILLED' THEN 'in_progress' WHEN 'OPEN' THEN 'in_progress' WHEN 'PENDING' THEN 'in_progress' WHEN 'SUBMITTED' THEN 'in_progress' WHEN 'FILLED' THEN 'complete' WHEN 'COMPLETED' THEN 'complete' WHEN 'CANCELLED' THEN 'failed' WHEN 'REJECTED' THEN 'failed' WHEN 'FAILED' THEN 'failed' WHEN 'ERROR' THEN 'failed' ELSE 'in_progress' END,
          'label', co.side||' '||coalesce(co.qty::text,'')||' '||coalesce(co.pair,'')||COALESCE(' @ '||co.price::text,'')||' — '||coalesce(co.status,'?'))
        WHEN ci.intent_id IS NULL THEN jsonb_build_object('status','not_started','label','Awaiting intent')
        WHEN v_is_today AND v_minutes < 160 THEN jsonb_build_object('status','in_progress','label','Placing order on VALR…')
        ELSE jsonb_build_object('status','failed','label','Order not placed')
      END,
      'settle', CASE
        WHEN cd.action = 'HOLD' OR (cd.customer_id IS NULL AND v_dec_status = 'complete') THEN jsonb_build_object('status','na','label','—')
        WHEN sa.message IS NOT NULL AND ci.intent_id IS NULL THEN jsonb_build_object('status','na','label','—')
        WHEN cp.customer_id IS NOT NULL AND cs.posted THEN jsonb_build_object('status','in_progress','label','Partly settled '||COALESCE(round(cs.btc,8)::text||' BTC ','')||'('||to_char(cs.posted_at AT TIME ZONE 'UTC','HH24:MI')||' UTC) — order still executing')
        WHEN cs.posted THEN jsonb_build_object('status','complete','label','Settled '||COALESCE(round(cs.btc,8)::text||' BTC ','')||COALESCE('@ '||round(cs.usdt,2)::text||' USDT','')||' ('||to_char(cs.posted_at AT TIME ZONE 'UTC','HH24:MI')||' UTC)')
        WHEN co.exchange_order_id IS NULL THEN jsonb_build_object('status','not_started','label','Awaiting fills')
        WHEN upper(coalesce(co.status,'')) IN ('FILLED','COMPLETED') THEN jsonb_build_object('status','in_progress','label','Posting to ledger…')
        WHEN upper(coalesce(co.status,'')) IN ('CANCELLED','REJECTED','FAILED','ERROR') THEN jsonb_build_object('status','na','label','Order did not fill')
        ELSE jsonb_build_object('status','not_started','label','Awaiting fills')
      END,
      'convert', CASE
        WHEN cc.customer_id IS NULL THEN jsonb_build_object('status','na','label','No USDPC conversion')
        WHEN cc.n_prebuy_pending > 0 THEN jsonb_build_object('status','in_progress','label','USDPC → USDT waiting for bids on VALR — '||to_char(COALESCE(cp.usdpc_left,0),'FM999G999G990D00')||' USDPC still to sell (auto-retry every 10 min)')
        WHEN cc.n_prebuy > 0 AND cc.n_prebuy_failed = 0 THEN jsonb_build_object('status','complete','label','USDPC pre-buy conversion complete ('||cc.n_prebuy::text||' intent(s))'||CASE WHEN cc.n_sweep_failed > 0 THEN ' · '||cc.n_sweep_failed::text||' sweep attempt(s) rejected by VALR' ELSE '' END)
        WHEN cc.n_failed_intents > 0 OR cc.n_failed_orders > 0 THEN jsonb_build_object('status','failed','label','USDPC conversion failed — '||cc.n_filled_orders::text||'/'||cc.n_intents::text||' filled')
        WHEN cc.n_filled_orders >= cc.n_intents AND cc.n_intents > 0 THEN jsonb_build_object('status','complete','label','USDPC '||CASE WHEN cc.has_prebuy AND cc.has_sweep THEN 'convert' WHEN cc.has_prebuy THEN 'pre-buy convert' ELSE 'sweep' END||' filled ('||cc.n_filled_orders::text||'/'||cc.n_intents::text||')')
        ELSE jsonb_build_object('status','in_progress','label','USDPC conversion in progress ('||cc.n_filled_orders::text||'/'||cc.n_intents::text||' filled)')
      END,
      'subtitle', jsonb_build_object(
        'step', CASE
          WHEN cp.customer_id IS NOT NULL THEN 'Partially executed'
          WHEN cs.posted THEN 'Settled'
          WHEN co.exchange_order_id IS NOT NULL THEN 'Executing'
          WHEN ci.intent_id IS NOT NULL THEN 'Sizing order'
          WHEN cd.customer_id IS NOT NULL AND sa.message IS NOT NULL THEN 'Order skipped'
          WHEN cd.customer_id IS NOT NULL THEN CASE WHEN cd.action = 'HOLD' THEN 'Hold' ELSE 'Decision ready' END
          WHEN v_dec_status = 'complete' THEN 'Skipped today'
          WHEN v_dec_status = 'failed' THEN 'Pipeline failed'
          ELSE 'Waiting on pipeline'
        END,
        'detail', CASE
          WHEN cp.customer_id IS NOT NULL THEN
            CASE WHEN cp.btc_left > 0 THEN round(100 * COALESCE(cf.btc_done,0) / NULLIF(COALESCE(cf.btc_done,0) + cp.btc_left, 0))::text||'% of the BTC order bought · ' ELSE '' END
            || to_char(cp.usdpc_left,'FM999G999G990D00')||' USDPC waiting for bids on VALR · auto-retry every 10 min'
          WHEN cs.posted THEN 'Last activity '||to_char(cs.posted_at AT TIME ZONE 'UTC','HH24:MI')||' UTC'
          WHEN co.exchange_order_id IS NOT NULL THEN co.side||' '||coalesce(co.qty::text,'')||' '||coalesce(co.pair,'')||COALESCE(' @ '||co.price::text,'')||' — '||coalesce(co.status,'?')
          WHEN ci.intent_id IS NOT NULL THEN ci.side||' '||coalesce(ci.amount::text,'')||' '||coalesce(ci.pair,'')||' — '||ci.status
          WHEN cd.customer_id IS NOT NULL AND sa.message IS NOT NULL THEN sa.message
          WHEN cd.customer_id IS NOT NULL THEN COALESCE(cd.note,'') || ' · alloc ' || round(COALESCE(cd.current_alloc,0)*100) || '% → ' || round(COALESCE(cd.target_alloc,0)*100) || '%'
          WHEN v_dec_status = 'complete' THEN 'No decision generated for this customer'
          ELSE v_dec_label
        END
      )
    ) ORDER BY ac.registration_status NULLS LAST, ac.customer_name)
  INTO v_customers
  FROM active_customers ac
  LEFT JOIN cust_decision   cd ON cd.customer_id = ac.customer_id
  LEFT JOIN cust_intent     ci ON ci.customer_id = ac.customer_id
  LEFT JOIN cust_skip_alert sa ON sa.customer_id = ac.customer_id
  LEFT JOIN cust_order      co ON co.customer_id = ac.customer_id
  LEFT JOIN cust_convert    cc ON cc.customer_id = ac.customer_id
  LEFT JOIN cust_settle     cs ON cs.customer_id = ac.customer_id
  LEFT JOIN cust_pending    cp ON cp.customer_id = ac.customer_id
  LEFT JOIN cust_fills      cf ON cf.customer_id = ac.customer_id;

  IF v_customers IS NULL AND v_dec_n = 0 THEN v_dec_status := 'na'; v_dec_label := 'No STH CB clients'; END IF;

  RETURN jsonb_build_object(
    'date', p_date, 'is_today', v_is_today, 'now_utc', v_now, 'signal_date', v_signal_date,
    'org_steps', jsonb_build_object(
      'tracker',   jsonb_build_object('status', v_trk_status, 'label', v_trk_label, 'ts', v_trk.computed_at),
      'decisions', jsonb_build_object('status', v_dec_status, 'label', v_dec_label)
    ),
    'customers', COALESCE(v_customers, '[]'::jsonb)
  );
END $function$;
