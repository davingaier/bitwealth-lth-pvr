import { getServiceKey } from "../_shared/supabaseKeys.ts";
import { requireOrgAdminAuto, unauthorizedResponse } from "../_shared/adminAuth.ts";
// ef_sweep_usdt_to_usdpc/index.ts
//
// Post-settlement step in the daily LTH PVR pipeline. After BTC sells have
// settled and the ledger has posted, any idle USDT belonging to a USDPC-enabled
// customer is swept into the yield-bearing USDPC stablecoin so it earns yield
// while waiting to be redeployed into BTC.
//
// It does NOT place exchange orders itself. It creates BUY conversion
// order_intents (pair USDPC/USDT, amount = idle USDT as the QUOTE amount). The
// orchestrator then runs a second execute -> poll -> post_ledger pass which
// executes these as MARKET orders (ef_execute_orders treats USDPC BUY
// conversions as quoteAmount spends) and books the resulting fills.
//
// Idempotent: one sweep intent per customer per trade_date (deterministic
// idempotency_key), so repeated invocations never double-sweep.

import { getServiceClient, yyyymmdd } from "./client.ts";
import { logAlert } from "../_shared/alerting.ts";
import { loadUsdpcConfig, splitConversionAmount, USDPC_PAIR } from "../_shared/usdpc.ts";
import { resolveCustomerCredentials } from "../_shared/valrCredentials.ts";
import { getAccountBalances, pickAvailable } from "../_shared/valrClient.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// ── Live-VALR sizing / divergence alerting ───────────────────────────────────
// balances_daily.usdt_balance is a ledger rollup that can diverge from the real
// VALR available USDT. We therefore size the sweep off the customer's LIVE VALR
// USDT (so we never try to convert funds the account does not actually hold).
//
// We deliberately do NOT inject any reconciling ledger line. Doing so caused two
// production incidents on customer 49: the ledger already reconstructs the real
// balance on its own, so an injected `adjustment` double-books — and because
// balances_daily is re-derived by two inconsistent processes (incremental
// ef_post_ledger_and_balances vs cumulative carry_forward_daily_balances), the
// injected line then oscillated / inflated the balance on later days. The ledger
// is the source of truth; divergences are surfaced via alerts for manual review.
const RECON_EPSILON_USDT  = 0.01;  // ignore sub-cent drift when alerting
const RECON_EPSILON_USDPC = 1.00;  // alert if live vs DB USDPC diverges by ≥ 1 unit

Deno.serve(async (req: Request) => {
  // Allow the Admin UI to invoke the forced single-customer sweep from the browser.
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const __caller = await requireOrgAdminAuto(req);
  if (!__caller.ok) return unauthorizedResponse(__caller, CORS);

  const sb = getServiceClient();
  const org_id = Deno.env.get("ORG_ID");
  if (!org_id) return new Response("ORG_ID missing", { status: 500, headers: CORS });

  // Optional request body:
  //   { customer_id?: number, force?: boolean }
  // - customer_id: restrict the sweep to a single customer (admin "force" action
  //   from the Pending Conversions card). Omitted → the normal daily all-customer
  //   sweep run by the pipeline orchestrator.
  // - force: when true, the idempotency key is made unique per invocation so a
  //   fresh sweep intent is created even if the customer already swept today.
  //   This is required for the manual force-convert button: a customer (e.g. one
  //   who converted ZAR→USDT after the morning sweep ran) has already-executed
  //   sweep intents under today's deterministic keys; without force we would
  //   upsert-collide onto those executed rows. force is ONLY honoured together
  //   with an explicit customer_id to keep the daily run fully idempotent.
  let targetCustomerId: number | null = null;
  let force = false;
  // chain: run execute → poll → post_ledger after creating intents (used by the hourly cron `usdpc_sweep_hourly`,
  // 2026-11-13: the only sweep ran at 03:00Z while the USDPC maker was absent, every chunk was rejected and nobody
  // retried — three clients sat in USDT all day after the trend-exit sells).
  let chain = false;
  try {
    if (req.headers.get("content-type")?.includes("application/json")) {
      const body = await req.json().catch(() => null);
      if (body && typeof body === "object") {
        if (body.customer_id != null && Number.isFinite(Number(body.customer_id))) {
          targetCustomerId = Number(body.customer_id);
        }
        if (body.force === true) force = true;
        if (body.chain === true) chain = true;
      }
    }
  } catch (_e) { /* ignore — treat as the default daily run */ }
  // Guard: force only applies to a single explicitly-targeted customer.
  if (force && targetCustomerId == null) force = false;

  const todayStr = yyyymmdd(new Date());
  const cfg = await loadUsdpcConfig(sb);

  // Enabled customers (LTH_PVR or STH_CB). 2026-11-07: only LIVE strategies that already have an exchange account —
  // prospects still in KYC/setup (e.g. 64, 65) have nothing to sweep and were raising "No exchange account" warnings hourly.
  let csQuery = sb
    .schema("public")
    .from("customer_strategies")
    .select("customer_id, strategy_code")
    .eq("org_id", org_id)
    .in("strategy_code", ["LTH_PVR", "STH_CB"])
    .eq("usdpc_enabled", true)
    .eq("live_enabled", true)
    .not("exchange_account_id", "is", null);
  if (targetCustomerId != null) csQuery = csQuery.eq("customer_id", targetCustomerId);
  const { data: csRows, error: csErr } = await csQuery;

  if (csErr) {
    console.error("customer_strategies query failed", csErr);
    return new Response(csErr.message, { status: 500, headers: CORS });
  }
  const enabledIds = Array.from(new Set((csRows ?? []).map((r: any) => Number(r.customer_id))));
  const sthCbIds = new Set((csRows ?? []).filter((r: any) => r.strategy_code === "STH_CB").map((r: any) => Number(r.customer_id)));

  // 2026-11-12: the sweep runs as the tail of the LTH PVR pipeline (~00:20Z), i.e. BEFORE the STH_CB decision run.
  // An STH_CB customer whose decision for today does not exist yet may be about to deploy that USDT (customer 65's
  // first deposit was swept into USDPC 11 s before her all-in join decision). Sweep STH_CB cash only once today's
  // decision exists, and never when that decision is a BUY that produced no BTC buy intent (e.g. intent sizing failed).
  // 2026-12-08: and never while the client's STH_CB target is 100 % BTC. Idle USDT then belongs in BTC — the poller's
  // mop-up and the next decision run ("Deploy contribution") put it there. Customer 65's 12.68 USDT residue from the R1
  // buy was pushed back towards USDPC every hour (VALR rejected each attempt).
  const sthCbDecisionToday = new Map<number, string>();
  const sthCbAllIn = new Set<number>();
  if (sthCbIds.size > 0 && !force) {
    const { data: decRows } = await sb
      .schema("sth_cb")
      .from("decisions_daily")
      .select("customer_id, action, target_alloc")
      .eq("org_id", org_id)
      .eq("trade_date", todayStr)
      .in("customer_id", Array.from(sthCbIds));
    for (const r of (decRows ?? []) as any[]) {
      sthCbDecisionToday.set(Number(r.customer_id), String(r.action ?? ""));
      if (Number(r.target_alloc) >= 0.999) sthCbAllIn.add(Number(r.customer_id));
    }
  }
  if (enabledIds.length === 0) {
    return new Response(JSON.stringify({ success: true, created: 0, skipped: 0, target_customer_id: targetCustomerId, force }), {
      headers: { "Content-Type": "application/json", ...CORS },
    });
  }

  // Single org-level exchange account (mirrors ef_create_order_intents).
  const { data: exchAcct, error: exchErr } = await sb
    .from("exchange_accounts")
    .select("exchange_account_id")
    .eq("org_id", org_id)
    .limit(1)
    .single();
  if (exchErr || !exchAcct) {
    console.error("No exchange account for org", exchErr);
    return new Response("no exchange account", { status: 500, headers: CORS });
  }

  let created = 0;
  let skipped = 0;

  for (const customer_id of enabledIds) {
    try {
      // Latest recorded (ledger-derived) USDT for this customer.
      const { data: balRows, error: balErr } = await sb
        .from("balances_daily")
        .select("usdt_balance, usdpc_balance")
        .eq("org_id", org_id)
        .eq("customer_id", customer_id)
        .order("date", { ascending: false })
        .limit(1);
      if (balErr) {
        await logAlert(sb, "ef_sweep_usdt_to_usdpc", "error",
          `Balance query failed for customer ${customer_id}: ${balErr.message}`,
          { customer_id, error: balErr.message }, org_id, customer_id);
        continue;
      }
      const dbUsdt  = Number(balRows?.[0]?.usdt_balance  ?? 0);
      const dbUsdpc = Number(balRows?.[0]?.usdpc_balance ?? 0);

      // ── Size off LIVE VALR; alert on divergence (no ledger writes) ──────────
      // Read the customer's real VALR available USDT and size the sweep off it,
      // so we never attempt to convert funds the account does not actually hold.
      // We do NOT book any reconciling ledger line: the ledger already
      // reconstructs the real balance, and injecting an `adjustment` double-books
      // (and, given balances_daily's dual incremental/cumulative derivation,
      // inflates the balance on later days). Divergence is surfaced via an alert
      // for manual review only. On any VALR failure we fall back to the recorded
      // figure so a hiccup never blocks the sweep.
      let effectiveUsdt = dbUsdt; // default: conservative, ledger-derived basis
      try {
        const creds = await resolveCustomerCredentials(sb, customer_id);
        // customerId MUST travel with the credentials: the server-side signer picks the customer's own key from it.
        // Without it the master key is used and an API-model customer's balance reads as the master's (49, 13 Nov).
        const liveBalances = await getAccountBalances(creds.subaccountId, {
          apiKey: creds.apiKey,
          apiSecret: creds.apiSecret,
          customerId: creds.customerId ?? customer_id,
        });
        // Partner-custody fees awaiting Finova's manual transfer are already charged
        // in the ledger but still physically in the subaccount — never sweep them.
        let heldFeeUsdt = 0;
        if (creds.accountModel === "finova_omnibus") {
          const { data: held } = await sb
            .from("valr_transfer_log")
            .select("amount")
            .eq("customer_id", customer_id)
            .eq("currency", "USDT")
            .eq("status", "deferred");
          heldFeeUsdt = (held ?? []).reduce((s: number, r: { amount: number }) => s + Number(r.amount), 0);
        }
        const liveUsdt  = Math.max(0, pickAvailable(liveBalances as any, "USDT") - heldFeeUsdt);
        // Reconciliation compares TOTAL USDPC (available + reserved): while the chunked executor is selling, the whole
        // balance is reserved by an in-flight IOC order and `available` reads 0 for a few seconds (false alarm 08 Nov 02:20Z).
        const usdpcRow = (liveBalances as any[]).find((b) => String(b?.currency ?? "").toUpperCase() === "USDPC");
        const liveUsdpc = Number(usdpcRow?.total ?? usdpcRow?.available ?? 0) || 0;
        // Same for USDT: an open BTC buy reserves the cash, so reconcile on the TOTAL and size the sweep on `available`
        // (49, 8 Dec 04:35Z: 21,599 USDT sat in a resting LIMIT and was reported as missing).
        const usdtRow = (liveBalances as any[]).find((b) => String(b?.currency ?? "").toUpperCase() === "USDT");
        const liveUsdtTotal = Math.max(0, (Number(usdtRow?.total ?? usdtRow?.available ?? 0) || 0) - heldFeeUsdt);
        const deltaUsdt  = +(liveUsdtTotal - dbUsdt).toFixed(8);
        const deltaUsdpc = +(liveUsdpc - dbUsdpc).toFixed(8);

        // Always size the actual sweep off the live (real) figure.
        effectiveUsdt = liveUsdt;

        // While today's orders are still executing, fills are on VALR but not yet in balances_daily (the ledger poster
        // runs at :05/:35, the same minute as this sweep) — a divergence then is timing, not a discrepancy
        // (49, 8 Dec 05:35Z: three buys from the previous 25 min reported as 10,920 USDT missing).
        let executing = false;
        if (Math.abs(deltaUsdt) > RECON_EPSILON_USDT || Math.abs(deltaUsdpc) > RECON_EPSILON_USDPC) {
          const { data: todays } = await sb
            .from("order_intents")
            .select("intent_id, status")
            .eq("customer_id", customer_id)
            .eq("trade_date", todayStr);
          const rows = (todays ?? []) as { intent_id: string; status: string }[];
          executing = rows.some((r) => r.status === "pending");
          if (!executing && rows.length) {
            const { data: recent } = await sb
              .from("exchange_orders")
              .select("exchange_order_id")
              .in("intent_id", rows.map((r) => r.intent_id))
              .gte("updated_at", new Date(Date.now() - 40 * 60_000).toISOString())
              .limit(1);
            executing = !!recent?.length;
          }
          if (executing) console.log(`sweep: customer ${customer_id} — orders executing; reconciliation skipped (ΔUSDT ${deltaUsdt.toFixed(2)}, ΔUSDPC ${deltaUsdpc.toFixed(4)})`);
        }

        if (!executing && Math.abs(deltaUsdt) > RECON_EPSILON_USDT) {
          // Recorded ledger balance and live VALR disagree. Surface it for manual
          // review — but never auto-correct the ledger from here.
          await logAlert(sb, "ef_sweep_usdt_to_usdpc", "warn",
            `Recorded USDT differs from live VALR for customer ${customer_id}: DB ${dbUsdt.toFixed(2)} vs VALR ${liveUsdtTotal.toFixed(2)} (Δ ${deltaUsdt.toFixed(2)}). Sweep sized off live balance; no ledger adjustment booked — review if persistent.`,
            { customer_id, live_usdt: liveUsdtTotal, live_usdt_available: liveUsdt, db_usdt: dbUsdt, delta: deltaUsdt }, org_id, customer_id);
        }

        if (!executing && Math.abs(deltaUsdpc) > RECON_EPSILON_USDPC) {
          // USDPC on VALR doesn't match the ledger-derived balance. This most
          // commonly means a manual USDPC buy/sell was executed directly on VALR
          // without going through the pipeline. Alert for manual review; no
          // ledger adjustment is ever written from here.
          await logAlert(sb, "ef_sweep_usdt_to_usdpc", "warn",
            `Recorded USDPC differs from live VALR for customer ${customer_id}: DB ${dbUsdpc.toFixed(4)} vs VALR ${liveUsdpc.toFixed(4)} (Δ ${deltaUsdpc.toFixed(4)}). No ledger adjustment booked — review ledger for un-booked conversions.`,
            { customer_id, live_usdpc: liveUsdpc, db_usdpc: dbUsdpc, delta: deltaUsdpc }, org_id, customer_id);
        }
      } catch (recEx) {
        // Live balance unavailable — fall back to the recorded figure.
        await logAlert(sb, "ef_sweep_usdt_to_usdpc", "warn",
          `Live VALR balance unavailable for customer ${customer_id}; sweeping off recorded balance. ${recEx instanceof Error ? recEx.message : String(recEx)}`,
          { customer_id, db_usdt: dbUsdt }, org_id, customer_id);
      }

      // Dust stays as USDT (do not sweep tiny amounts).
      if (effectiveUsdt < cfg.minOrderUsdt) {
        skipped++;
        continue;
      }

      if (sthCbIds.has(customer_id) && !force) {
        const action = sthCbDecisionToday.get(customer_id);
        let holdOff: string | null = null;
        if (action === undefined) {
          holdOff = "no STH_CB decision for today yet";
        } else if (sthCbAllIn.has(customer_id)) {
          holdOff = "STH_CB target is 100 % BTC — idle USDT is deployed to BTC, not swept";
        } else if (action === "BUY") {
          const { data: btcBuy } = await sb
            .from("order_intents")
            .select("intent_id")
            .eq("customer_id", customer_id)
            .eq("trade_date", todayStr)
            .eq("pair", "BTC/USDT")
            .eq("side", "BUY")
            .limit(1);
          if (!btcBuy?.length) holdOff = "today's STH_CB decision is BUY but no BTC buy intent exists";
        }
        if (holdOff) {
          console.log(`sweep: customer ${customer_id} — ${holdOff}; not sweeping ${effectiveUsdt.toFixed(2)} USDT`);
          skipped++;
          continue;
        }
      }

      const sweepUsdt = Math.floor(effectiveUsdt * 100) / 100;
      // NOTE: floor (not round) to 2 decimals. `effectiveUsdt` is the live VALR
      // available USDT; rounding half-up (.toFixed(2)) can produce a quote amount
      // GREATER than the real balance (e.g. 6192.63867639 → 6192.64), and the
      // market BUY then fails with VALR "Insufficient Balance". Flooring leaves
      // sub-cent dust as USDT and guarantees quote ≤ available.
      // VALR caps a single USDPC BUY at ~10 000 USDT (quote). Split larger
      // sweeps into multiple intents, each its own market order.
      const chunks = splitConversionAmount(sweepUsdt, cfg.maxQuoteUsdt, 2);
      // Per-run key: a date-only key let later runs overwrite an already-executed intent, stranding that chunk.
      const { data: inflight } = await sb
        .from("order_intents")
        .select("intent_id")
        .eq("customer_id", customer_id)
        .eq("trade_date", todayStr)
        .eq("reason", "usdpc_sweep")
        .eq("status", "pending")
        .limit(1);
      if (inflight?.length) {
        skipped++;
        continue;
      }
      // 2026-11-07: never sweep USDT that a still-pending BTC buy (or its USDPC→USDT funding conversion) is waiting
      // for — the 03:00 sweep bought back the 123 USDT the join had just raised for customer 999. Any trade_date: a
      // conversion that completes late in the day must not be swept by the next run after midnight UTC.
      const { data: buyPending } = await sb
        .from("order_intents")
        .select("intent_id, pair, side, reason, trade_date")
        .eq("customer_id", customer_id)
        .eq("status", "pending")
        .or("and(pair.eq.BTC/USDT,side.eq.BUY),reason.eq.usdpc_prebuy_convert")
        .limit(1);
      if (buyPending?.length) {
        console.log(`sweep: customer ${customer_id} has a pending BUY / funding conversion today — not sweeping ${effectiveUsdt.toFixed(2)} USDT`);
        skipped++;
        continue;
      }
      const runTag = `|${force ? "FORCE" : "RUN"}|${Date.now()}`;
      let chunkErr = false;
      for (let ci = 0; ci < chunks.length; ci++) {
        const chunkUsdt = chunks[ci];
        if (!(chunkUsdt > 0)) continue;
        const keyParts = [org_id, customer_id.toString(), todayStr, "USDPC_SWEEP", String(ci) + runTag].join("|");
        const keyHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(keyParts));
        const idKey = Array.from(new Uint8Array(keyHash)).map((b) => b.toString(16).padStart(2, "0")).join("");

        const ins = await sb.from("order_intents").upsert({
          org_id,
          customer_id,
          trade_date: todayStr,
          pair: USDPC_PAIR,
          side: "BUY", // buy USDPC, spend USDT (quote)
          amount: chunkUsdt, // QUOTE amount (USDT) — executor uses quoteAmount for USDPC BUY
          limit_price: null, // market order
          base_asset: "USDPC",
          quote_asset: "USDT",
          exchange_account_id: exchAcct.exchange_account_id,
          idempotency_key: idKey,
          reason: "usdpc_sweep",
          note: chunks.length > 1
            ? `Sweep idle USDT into USDPC (chunk ${ci + 1}/${chunks.length}: ${chunkUsdt.toFixed(2)} of ${sweepUsdt.toFixed(2)})`
            : `Sweep ${sweepUsdt.toFixed(2)} idle USDT into USDPC`,
        }, { onConflict: "idempotency_key" });

        if (ins.error) {
          chunkErr = true;
          await logAlert(sb, "ef_sweep_usdt_to_usdpc", "error",
            `Sweep intent upsert failed for customer ${customer_id}: ${ins.error.message}`,
            { customer_id, sweepUsdt, chunk: ci + 1, chunks: chunks.length, error: ins.error.message }, org_id, customer_id);
        }
      }
      if (chunkErr) continue;
      created++;
    } catch (err) {
      await logAlert(sb, "ef_sweep_usdt_to_usdpc", "error",
        `Sweep failed for customer ${customer_id}`,
        { customer_id, error: err instanceof Error ? err.message : String(err) }, org_id, customer_id);
    }
  }

  console.info(`ef_sweep_usdt_to_usdpc: created=${created}, skipped=${skipped}`);

  // When invoked as a forced single-customer sweep from the Admin UI, run the
  // downstream execute -> poll -> post_ledger pass server-side (service-to-service,
  // no CORS) so the browser only ever calls this one function. The daily pipeline
  // run (no force) skips this — the orchestrator handles the sequence itself.
  let pipeline: Array<{ step: string; ok: boolean; status: number }> | undefined;
  if ((force || chain) && created > 0) {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceKey = getServiceKey();
    const callEf = async (name: string) => {
      const r = await fetch(`${supabaseUrl}/functions/v1/${name}`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${serviceKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      return { step: name, ok: r.ok, status: r.status };
    };
    pipeline = [];
    for (const name of ["ef_execute_orders", "ef_poll_orders", "ef_post_ledger_and_balances"]) {
      try {
        const res = await callEf(name);
        pipeline.push(res);
        if (!res.ok) {
          console.error(`forced sweep step ${name} failed (${res.status})`);
          break;
        }
      } catch (err) {
        console.error(`forced sweep step ${name} error:`, err);
        pipeline.push({ step: name, ok: false, status: 0 });
        break;
      }
    }
  }

  return new Response(JSON.stringify({ success: true, created, skipped, target_customer_id: targetCustomerId, force, chain, pipeline }), {
    headers: { "Content-Type": "application/json", ...CORS },
  });
});
