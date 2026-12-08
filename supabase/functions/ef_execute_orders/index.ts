import { getServiceKey } from "../_shared/supabaseKeys.ts";
import { requireOrgAdminAuto, unauthorizedResponse } from "../_shared/adminAuth.ts";
import { getServiceClient } from "./client.ts";
import { placeLimitOrder, placeMarketOrder, getOrderBook, getBalances, getOrderSummaryByCustomerOrderId, getMarketPrice } from "./valrClient.ts";
import { logAlert } from "./alerting.ts";
import { resolveCustomerCredentials, toRequestCredentials } from "../_shared/valrCredentials.ts";
import { USDPC_PAIR } from "../_shared/usdpc.ts";
import { bidDepthAtOrAbove, runProRataSell, usdpcReferencePrice } from "../_shared/usdpc_allocation.ts";
import type { ConvCustomerState, ConvIntentState, ProRataResult, UsdpcReference } from "../_shared/usdpc_allocation.ts";

// Poll just-placed USDPC conversion MARKET order(s) until they reach a FINAL
// state (Filled/Cancelled/Failed), so the USDT they raise is actually settled
// and available before the dependent BTC buy is sized/placed. This replaces a
// blind fixed sleep: it returns as soon as the conversions settle (usually well
// under a second for a MARKET order) and is bounded by `maxMs`. VALR's
// order-summary endpoint returns HTTP 400 for a still-working order, so a throw
// is treated as "not settled yet" and we keep polling.
async function waitForConversionsSettled(
  convs: { intentId: string; subaccountId: string | null; credentials: { apiKey: string; apiSecret: string } | null }[],
  maxMs = 12000,
): Promise<void> {
  if (convs.length === 0) return;
  const deadline = Date.now() + maxMs;
  const pending = new Set(convs.map((_, idx) => idx));
  // Brief initial delay so the first status query usually sees a final state.
  await new Promise((r) => setTimeout(r, 500));
  while (pending.size > 0 && Date.now() < deadline) {
    for (const idx of [...pending]) {
      const c = convs[idx];
      try {
        const summary = await getOrderSummaryByCustomerOrderId(
          c.intentId,
          USDPC_PAIR,
          c.subaccountId,
          c.credentials,
        );
        const last = Array.isArray(summary) ? summary[0] : summary;
        const st = String(last?.orderStatusType ?? last?.orderStatus ?? last?.status ?? "");
        if (st === "Filled" || st === "Cancelled" || st === "Failed") {
          pending.delete(idx);
        }
      } catch (_e) {
        // HTTP 400 / order not final yet — keep polling.
      }
    }
    if (pending.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 700));
    }
  }
}

Deno.serve(async (req: Request)=>{
  if (req.method === "OPTIONS") return new Response("ok", { headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" } });
  const __caller = await requireOrgAdminAuto(req);
  if (!__caller.ok) return unauthorizedResponse(__caller);
  const sb = getServiceClient();
  const org_id = Deno.env.get("ORG_ID");
  const todayDate = new Date().toISOString().slice(0, 10);
  if (!org_id) return new Response("ORG_ID missing", {
    status: 500
  });
  const todayStr = new Date().toISOString().slice(0, 10);

  // ── USDPC/USDT liquidity model (2026-11-07, revised 2026-12-08) ──────────────────────────────────────────
  // The pair is a thin market-maker quote (a laddered bid, a few 10k deep, often absent for hours) with a 1.5 %
  // exchange slippage band and a 46 000-base per-order cap. LIMIT sells do not fill (Davin's tests), so we sell
  // MARKET in chunks no larger than the bid depth above our floor, looping while the maker replenishes; whatever is
  // left stays `pending` for the 10-min retry cron. The dependent BTC buy is sized to the USDT actually raised.
  //
  // 2026-12-08 (first all-in signal with three funded clients — 106,769 USDPC to sell into 41,360 of bids):
  //   • FLOOR is anchored: USDPC_MAX_SLIPPAGE below the median of the stored daily prices from before today. It used
  //     to follow VALR's mark, which is the last trade — our own sells dragged it from 1.2123 to 1.1855 and the "1 %"
  //     limit with it.
  //   • DEPTH is shared pro rata across clients, in interleaved slices with a rotating start, instead of the first
  //     client in the queue taking the best bids (999 filled 100 % at 1.204; 49 got 30 % at 1.191).
  //   • The floor is enforced BY THE ORDER: every chunk is a LIMIT sell at the floor price with timeInForce IOC
  //     (fill what is bid at the floor or better, cancel the rest). The first version sent MARKET orders sized from
  //     the public order book — at 04:20Z the book still showed 16,000 of bids that the previous round had just
  //     taken, and the second round's market orders ran down the ladder to ~1.188, 0.35 % under the floor, until
  //     VALR's own band cancelled them. A snapshot can be stale; a limit price cannot.
  const USDPC_MAX_SLIPPAGE = Number(Deno.env.get("USDPC_MAX_SLIPPAGE") ?? "0.01");   // vs the anchored reference
  const USDPC_MAX_BASE_PER_ORDER = 46_000;                                            // VALR pair limit
  const USDPC_MIN_CHUNK = 1;                                                          // VALR min base
  const USDPC_MAX_ROUNDS = 12;
  const USDPC_TICK = 0.00001;           // VALR USDPCUSDT price increment
  const USDPC_ROUND_SLICES = 3;         // with several clients, offer a third of the visible depth per round …
  const USDPC_MIN_SLICE = 1_000;        // … but never slices smaller than this
  const USDPC_PHASE_BUDGET_MS = 70_000; // stop starting new rounds after this; the retry cron continues
  const BTC_MIN_BUY_USDT = 10;
  const usdpcPairCode = USDPC_PAIR.replace("/", "");
  async function usdpcMarkPrice(): Promise<number> {
    const r = await fetch(`https://api.valr.com/v1/public/${usdpcPairCode}/marketsummary`);
    if (!r.ok) throw new Error(`marketsummary ${r.status}`);
    const j = await r.json();
    const mark = Number(j?.markPrice ?? j?.lastTradedPrice ?? 0);
    if (!(mark > 0)) throw new Error("no mark price");
    return mark;
  }
  /** Reference for the sell floor: median of the last 7 stored daily prices before today (live mark only as bootstrap). */
  async function usdpcReference(): Promise<UsdpcReference & { mark: number }> {
    let mark = 0;
    try { mark = await usdpcMarkPrice(); } catch (_e) { /* reference does not need it when history exists */ }
    const { data: hist } = await sb.from("usdpc_prices_daily").select("date, price_usd").lt("date", todayDate).order("date", { ascending: false }).limit(7);
    // deno-lint-ignore no-explicit-any
    const ref = usdpcReferencePrice((hist ?? []).map((h: any) => Number(h.price_usd)), mark);
    if (!(ref.price > 0)) throw new Error("no USDPC reference price (no stored history and no live mark)");
    return { ...ref, mark };
  }
  /** Bid depth (base units) at or above `floor`. */
  async function usdpcSellDepth(floor: number): Promise<{ depth: number; bestBid: number }> {
    const book = await getOrderBook(USDPC_PAIR);
    return { depth: bidDepthAtOrAbove(book.Bids ?? [], floor), bestBid: Number(book.Bids?.[0]?.price ?? 0) };
  }
  /** Poll one order (by customerOrderId) to a final state; returns the VALR summary (executed qty derived). */
  async function waitFinal(customerOrderId: string, subaccountId: string | null, credentials: { apiKey: string; apiSecret: string } | null, maxMs = 15000) {
    const deadline = Date.now() + maxMs;
    await new Promise((r) => setTimeout(r, 400));
    // deno-lint-ignore no-explicit-any
    let last: any = null;
    while (Date.now() < deadline) {
      try {
        const s = await getOrderSummaryByCustomerOrderId(customerOrderId, USDPC_PAIR, subaccountId, credentials);
        last = Array.isArray(s) ? s[0] : s;
        const st = String(last?.orderStatusType ?? last?.orderStatus ?? last?.status ?? "");
        // final states: Filled / Cancelled / Failed / Expired / "Partially Filled and Cancelled Due To Slippage"
        // (a plain "Partially Filled" is a resting order and is NOT final)
        if (st === "Filled" || /cancel|fail|expired/i.test(st)) break;
      } catch (_e) { /* 400 while working */ }
      await new Promise((r) => setTimeout(r, 600));
    }
    const orig = Number(last?.originalQuantity ?? 0);
    const rem = Number(last?.remainingQuantity ?? orig);
    return { summary: last, status: String(last?.orderStatusType ?? ""), executed: Math.max(0, orig - rem) };
  }
  // customers whose USDPC→USDT conversion is still incomplete after this run (BTC buy must not be finalised)
  const conversionIncomplete = new Set<number>();
  // pending intents for today
  const { data: intents, error } = await sb.from("order_intents").select("*").eq("org_id", org_id).eq("status", "pending").eq("trade_date", todayDate);
  if (error) {
    console.error("order_intents select failed", error);
    return new Response(error.message, {
      status: 500
    });
  }
  const count = intents?.length ?? 0;
  console.log(`ef_execute_orders: found ${count} pending intents for org ${org_id} and trade_date ${todayDate}`);
  // 2026-11-08: close prior-day STH_CB funding/buy intents that today's engine has re-planned. The engine sizes today's
  // intents from the live balance, so yesterday's remainder is already included; leaving them pending blocked the mop-up
  // ("executor still has work") and would double-execute if depth appeared for both.
  if (count > 0) {
    const todaysCustomers = [...new Set((intents ?? []).map((i: any) => Number(i.customer_id)))];
    for (const cid of todaysCustomers) {
      const { data: stale } = await sb.from("order_intents").select("intent_id, pair, side, amount, trade_date")
        .eq("org_id", org_id).eq("customer_id", cid).eq("status", "pending").lt("trade_date", todayDate)
        .or("reason.eq.usdpc_prebuy_convert,and(pair.eq.BTC/USDT,side.eq.BUY)");
      for (const s of stale ?? []) {
        await sb.from("order_intents").update({ status: "executed", note: `superseded by ${todayDate} re-plan (closed by ef_execute_orders)` }).eq("intent_id", s.intent_id);
        console.log(`ef_execute_orders: closed superseded ${s.trade_date} intent ${s.intent_id} (${s.pair} ${s.side} ${s.amount}) for customer ${cid}`);
      }
    }
  }
  if (!intents || intents.length === 0) {
    return new Response(`no pending intents for org ${org_id} and trade_date ${todayDate}`, {
      status: 200
    });
  }

  // USDPC conversion intents must execute BEFORE the BTC buys they fund, so
  // order the queue conversions-first.
  const isUsdpcConversion = (row: any) =>
    String(row.pair ?? "").replace("/", "").toUpperCase() === USDPC_PAIR.replace("/", "").toUpperCase();
  intents.sort((a, b) => (isUsdpcConversion(b) ? 1 : 0) - (isUsdpcConversion(a) ? 1 : 0));
  let convertedThisRun = false;
  // USDPC conversion orders placed in this run, awaiting settlement before the
  // first BTC buy is sized/placed.
  const pendingConversions: { intentId: string; subaccountId: string | null; credentials: { apiKey: string; apiSecret: string } | null }[] = [];

  let successCount = 0;
  let errorCount = 0;

  // ── Account resolution (exchange account + VALR credentials) — once per customer per run ─────────────────
  type Acct = { exchange_account_id: string; subaccountId: string | null; credentials: ReturnType<typeof toRequestCredentials> };
  const acctCache = new Map<number, Acct | null>();
  // deno-lint-ignore no-explicit-any
  async function resolveAccount(i: any): Promise<Acct | null> {
    const cid = Number(i.customer_id);
    if (acctCache.has(cid)) return acctCache.get(cid) ?? null;
    // find customer's exchange_account_id (from consolidated table)
    const { data: cs } = await sb.schema("public").from("customer_strategies").select("exchange_account_id").eq("org_id", org_id).eq("customer_id", i.customer_id).order("effective_from", {
      ascending: false
    }).limit(1);
    const exchange_account_id = cs?.[0]?.exchange_account_id ?? null;
    if (!exchange_account_id) {
      console.warn(`No exchange_account_id for customer ${i.customer_id}, skipping intent ${i.intent_id}`);
      await logAlert(
        sb,
        "ef_execute_orders",
        "error",
        `No exchange account configured for customer ${i.customer_id}`,
        {
          customer_id: i.customer_id,
          intent_id: i.intent_id,
          trade_date: todayDate
        },
        org_id,
        i.customer_id
      );
      acctCache.set(cid, null);
      return null;
    }
    // Look up VALR credentials for this customer (subaccount, API and Finova omnibus models)
    try {
      const creds = await resolveCustomerCredentials(sb, i.customer_id);
      const acct: Acct = { exchange_account_id, subaccountId: creds.subaccountId, credentials: toRequestCredentials(creds) };
      acctCache.set(cid, acct);
      return acct;
    } catch (credErr) {
      const errMsg = credErr instanceof Error ? credErr.message : String(credErr);
      console.error(`Credential resolution failed for customer ${i.customer_id}:`, errMsg);
      await logAlert(sb, "ef_execute_orders", "error",
        `Credential resolution failed: ${errMsg}`,
        { customer_id: i.customer_id, intent_id: i.intent_id, exchange_account_id, error: errMsg },
        org_id, i.customer_id);
      acctCache.set(cid, null);
      return null;
    }
  }

  // ── Phase 1 — USDPC → USDT funding conversions, shared pro rata across customers (2026-12-08) ───────────
  // All pending SELL conversions are executed here, before any BTC buy, so that scarce bid depth is split in
  // proportion to what each customer still needs (see the liquidity model above). The main loop skips them.
  const handledConversions = new Set<string>();
  {
    // deno-lint-ignore no-explicit-any
    type IntentState = ConvIntentState & { row: any };
    type Cust = ConvCustomerState<Acct> & { intents: IntentState[] };
    // deno-lint-ignore no-explicit-any
    const sellConvs = (intents as any[]).filter((r) => isUsdpcConversion(r) && String(r.side).toUpperCase() === "SELL")
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    const custs: Cust[] = [];
    for (const row of sellConvs) {
      handledConversions.add(row.intent_id);
      const acct = await resolveAccount(row);
      if (!acct) { errorCount++; continue; }
      let c = custs.find((x) => x.customerId === Number(row.customer_id));
      if (!c) { c = { customerId: Number(row.customer_id), acct, intents: [] }; custs.push(c); }
      const { count: priorChunks } = await sb.from("exchange_orders").select("exchange_order_id", { count: "exact", head: true }).eq("intent_id", row.intent_id);
      c.intents.push({ row, intentId: row.intent_id, remaining: Number(row.amount), chunkNo: Number(priorChunks ?? 0), sold: 0, raised: 0, placed: 0 });
    }
    // never try to sell more than the USDPC actually on the account
    for (const c of custs) {
      try {
        const bals = await getBalances(c.acct.subaccountId, c.acct.credentials);
        let left = Number(bals["USDPC"] ?? 0);   // the call succeeded: a missing row means no USDPC
        if (Number.isFinite(left) && left >= 0) {
          for (const ci of c.intents) { ci.remaining = +Math.min(ci.remaining, left).toFixed(8); left = Math.max(0, left - ci.remaining); }
        }
      } catch (_balErr) { /* fall back to the sized amounts */ }
    }

    if (custs.length) {
      let ref: (UsdpcReference & { mark: number }) | null = null;
      try { ref = await usdpcReference(); } catch (refErr) { console.error("USDPC reference price unavailable — conversions left pending:", refErr instanceof Error ? refErr.message : String(refErr)); }
      const floor = ref ? ref.price * (1 - USDPC_MAX_SLIPPAGE) : 0;
      // limit price = the floor rounded UP to the tick, so a fill can never be below the floor
      const floorPx = (Math.ceil(floor / USDPC_TICK - 1e-9) * USDPC_TICK).toFixed(5);
      const rejections: string[] = [];
      let run: ProRataResult = { rounds: 0, lastDepth: 0, lastBestBid: 0, bookGone: false };
      if (ref) {
        const refNow = ref;
        run = await runProRataSell<Acct>(custs, {
          readDepth: () => usdpcSellDepth(floor),
          sell: async (c, ci, chunk, coid, ctx) => {
            // LIMIT at the floor, immediate-or-cancel: fills only against bids at the floor or better and cancels
            // the remainder, whatever the order-book snapshot said. A synchronous VALR rejection throws; the loop
            // treats that as "no depth right now", stops the phase and leaves the rest to the retry cron.
            let convResp;
            try {
              convResp = await placeLimitOrder({
                side: "SELL", pair: USDPC_PAIR, price: floorPx, quantity: String(chunk),
                customerOrderId: coid, timeInForce: "IOC", postOnly: false,
              }, c.acct.subaccountId, c.acct.credentials);
            } catch (placeErr) {
              const pm = placeErr instanceof Error ? placeErr.message : String(placeErr);
              console.warn(`USDPC chunk for intent ${ci.intentId} (customer ${c.customerId}) rejected at placement: ${pm}`);
              rejections.push(pm.slice(0, 200));
              throw placeErr;
            }
            const fin = await waitFinal(coid, c.acct.subaccountId, c.acct.credentials);
            await sb.from("exchange_orders").insert({
              org_id, exchange_account_id: c.acct.exchange_account_id, intent_id: ci.intentId, ext_order_id: convResp?.orderId ?? convResp?.id,
              // price stays 0: ef_poll_orders must never treat a conversion chunk as a resting LIMIT to "fall back" from
              pair: USDPC_PAIR, side: "SELL", price: 0, qty: chunk,
              status: "submitted",  // ef_poll_orders finalises (books partial-cancelled chunks as fills)
              raw: { valr: convResp, subaccountId: c.acct.subaccountId, order_type: "LIMIT_IOC", limit_price: floorPx, usdpc_conversion: true, reason: (ci as IntentState).row?.reason,
                     chunk: ci.chunkNo, customer_order_id: coid, depth_at_place: ctx.depth, mark_at_place: refNow.mark, ref_price: refNow.price, ref_source: refNow.source,
                     floor, round: ctx.round, pro_rata_alloc: ctx.alloc, first_status: fin.status, first_executed: fin.executed },
            });
            // VALR reports an IOC that found nothing at the limit as Failed / "Immediate Or Cancel order did not match and
            // was therefore cancelled" — that is the normal "no bids at the floor" outcome, not a rejection.
            const failedReason = String(fin.summary?.failedReason || fin.status);
            if (fin.executed <= 0 && /fail/i.test(fin.status) && !/did not match/i.test(failedReason)) rejections.push(failedReason.slice(0, 200));
            const avg = Number(fin.summary?.averagePrice);
            return { executed: fin.executed, avgPrice: avg > 0 ? avg : null };
          },
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
          now: () => Date.now(),
        }, {
          minChunk: USDPC_MIN_CHUNK, maxPerOrder: USDPC_MAX_BASE_PER_ORDER, maxRounds: USDPC_MAX_ROUNDS,
          roundSlices: USDPC_ROUND_SLICES, minSlice: USDPC_MIN_SLICE, budgetMs: USDPC_PHASE_BUDGET_MS, replenishMs: 800,
        });
      }
      const { rounds, lastDepth, lastBestBid } = run;
      // An IOC limit sell that VALR refuses outright (not merely "nothing to match") would stall every conversion
      // silently — surface it once per day per reason.
      for (const reason of [...new Set(rejections)]) {
        const { count: seen } = await sb.schema("public").from("alert_events").select("alert_id", { count: "exact", head: true })
          .eq("component", "ef_execute_orders").is("resolved_at", null).gte("created_at", `${todayDate}T00:00:00Z`).like("message", "USDPC sell order rejected by VALR%");
        if (Number(seen ?? 0) > 0) break;
        await logAlert(sb, "ef_execute_orders", "warn",
          `USDPC sell order rejected by VALR: ${reason} — limit ${floorPx} IOC; conversions stay pending and the 10-min retry continues`,
          { reason, limit_price: floorPx, floor, ref_price: ref?.price ?? null, mark: ref?.mark ?? null, best_bid: lastBestBid, depth: lastDepth }, org_id);
      }
      const remainingOf = (c: Cust) => c.intents.reduce((s, x) => s + x.remaining, 0);

      const slipPct = +(USDPC_MAX_SLIPPAGE * 100).toFixed(2);
      const refLabel = ref ? `${ref.source === "median" ? `${ref.samples}-day median` : "live mark"} ${ref.price.toFixed(5)}` : "reference price (unavailable)";
      const bookTxt = ref
        ? `bids ≥ ${floor.toFixed(5)} (${slipPct}% below ${refLabel}) were ${lastDepth.toFixed(2)} (best bid ${lastBestBid})`
        : "no reference price available";
      for (const c of custs) {
        const custSold = c.intents.reduce((s, x) => s + x.sold, 0);
        const custRaised = c.intents.reduce((s, x) => s + x.raised, 0);
        const custPlaced = c.intents.reduce((s, x) => s + x.placed, 0);
        for (const ci of c.intents) {
          const i = ci.row;
          const baseNote = String(i.note ?? "").split(" | ")[0];         // keep the sizing note, replace the run summary
          const summaryTxt = `sold ${ci.sold.toFixed(2)} USDPC (≈${ci.raised.toFixed(2)} USDT) in ${ci.placed} chunk(s) this run; remaining ${ci.remaining.toFixed(2)}; ${bookTxt}`;
          if (ci.remaining < USDPC_MIN_CHUNK) {
            await sb.from("order_intents").update({ status: "executed", note: `${baseNote} | ${summaryTxt}`.slice(0, 500) }).eq("intent_id", i.intent_id);
            successCount++;
            continue;
          }
          // keep the intent pending with the remaining amount so the retry cron (every 10 min) continues
          await sb.from("order_intents").update({ amount: ci.remaining, note: `${baseNote} | ${summaryTxt}`.slice(0, 500) }).eq("intent_id", i.intent_id);
          conversionIncomplete.add(c.customerId);
          if (ci.placed) successCount++;
          // Nothing sold for this customer: warn once per intent (deduped); zero-progress repeats every 10 min while the
          // maker is absent go to the function log only (the retry cron owns them).
          if (custSold <= 0) {
            const { count: already } = await sb.schema("public").from("alert_events").select("alert_id", { count: "exact", head: true })
              .eq("component", "ef_execute_orders").eq("customer_id", i.customer_id).is("resolved_at", null).like("message", `%no USDPC depth%intent ${i.intent_id}%`);
            if (Number(already ?? 0) === 0) {
              await logAlert(sb, "ef_execute_orders", "warn",
                `USDPC conversion for customer ${i.customer_id}: no USDPC depth within ${slipPct}% of the ${refLabel} — intent ${i.intent_id} (${ci.remaining.toFixed(2)} USDPC) stays pending; the 10-min retry continues`,
                { customer_id: i.customer_id, intent_id: i.intent_id, remaining: ci.remaining, depth: lastDepth, floor, ref_price: ref?.price ?? null, ref_source: ref?.source ?? null, mark: ref?.mark ?? null, best_bid: lastBestBid }, org_id, i.customer_id);
            } else {
              console.log(`USDPC conversion ${i.intent_id}: ${summaryTxt}`);
            }
          }
        }
        const custRemaining = remainingOf(c);
        if (custSold > 0 && custRemaining >= USDPC_MIN_CHUNK) {
          await logAlert(sb, "ef_execute_orders", "info",
            `USDPC conversion for customer ${c.customerId} progressed — sold ${custSold.toFixed(2)} USDPC (≈${custRaised.toFixed(2)} USDT) in ${custPlaced} order(s)${custs.length > 1 ? `, shared pro rata with ${custs.length - 1} other client(s)` : ""}; remaining ${custRemaining.toFixed(2)}; ${bookTxt}; will retry`,
            { customer_id: c.customerId, remaining: custRemaining, sold: custSold, raised_usdt: custRaised, orders: custPlaced, rounds, depth: lastDepth, floor, ref_price: ref?.price ?? null, ref_source: ref?.source ?? null, mark: ref?.mark ?? null, best_bid: lastBestBid }, org_id, c.customerId);
        }
        if (custSold > 0) convertedThisRun = true;
      }
    }
  }

  for (const i of intents ?? []){
    try {
      if (handledConversions.has(i.intent_id)) continue;   // USDPC → USDT conversions were executed in phase 1
      const acct = await resolveAccount(i);
      if (!acct) {
        errorCount++;
        continue;
      }
      const { exchange_account_id, subaccountId, credentials } = acct;
      // --- USDPC CONVERSION PATH (market order on USDPC/USDT) ---
      // Only BUY conversions (the sweep of idle USDT into USDPC) reach this point; they are always MARKET orders
      // and are ordered first in the queue.
      if (isUsdpcConversion(i)) {
        try {
          const convSide = i.side.toUpperCase() === "BUY" ? "BUY" : "SELL";
          if (convSide === "SELL") continue;                 // defensive — sells belong to phase 1
          // ── BUY USDPC with an exact USDT (quote) amount (sweep) ──
          const amountStr = String(i.amount);
          const useQuote = true;
          const convResp = await placeMarketOrder(
            USDPC_PAIR,
            convSide,
            amountStr,
            i.intent_id,
            subaccountId,
            credentials,
            useQuote,
          );
          const convExtId = convResp?.orderId ?? convResp?.id;
          await sb.from("exchange_orders").insert({
            org_id,
            exchange_account_id,
            intent_id: i.intent_id,
            ext_order_id: convExtId,
            pair: USDPC_PAIR,
            side: convSide,
            price: 0,
            qty: amountStr,
            status: "submitted",
            raw: { valr: convResp, subaccountId, order_type: "MARKET", usdpc_conversion: true, reason: i.reason },
          });
          await sb.from("order_intents").update({ status: "executed" }).eq("intent_id", i.intent_id);
          convertedThisRun = true;
          pendingConversions.push({ intentId: i.intent_id, subaccountId, credentials });
          successCount++;
        } catch (convErr) {
          const cm = convErr instanceof Error ? convErr.message : String(convErr);
          console.error("USDPC conversion failed", convErr);
          await logAlert(
            sb,
            "ef_execute_orders",
            "error",
            `USDPC conversion order failed: ${cm}`,
            { customer_id: i.customer_id, intent_id: i.intent_id, side: i.side, pair: USDPC_PAIR, amount: i.amount, error: cm },
            org_id,
            i.customer_id,
          );
          await sb.from("order_intents").update({ status: "error", reason: `USDPC conversion failed: ${cm}` }).eq("intent_id", i.intent_id);
          errorCount++;
        }
        continue;
      }
      // Give a just-placed conversion a moment to settle into available USDT
      // before the first BTC buy is sized/placed in this run. Polls the
      // conversion order status (bounded) rather than sleeping a fixed interval,
      // so it proceeds as soon as the USDT is actually settled.
      if (convertedThisRun) {
        await waitForConversionsSettled(pendingConversions);
        pendingConversions.length = 0;
        convertedThisRun = false;
      }
      // --- DETERMINE ORDER TYPE & EXECUTE ---
      const side = i.side.toUpperCase() === "SELL" ? "SELL" : "BUY";
      const pair = "BTCUSDT"; // VALR pair code (vs "BTC/USDT" internal) 
      const isMarketOrder = i.limit_price === null || i.limit_price === undefined;
      // ── Budget a BUY to the USDT actually on the account (2026-11-07) ─────────────────────────────────────
      // When the funding conversion only partly filled, buy what the raised USDT covers, keep the intent pending
      // for the remainder, and never place a buy VALR will reject for insufficient balance.
      let effQty = Number(i.amount);
      let btcPartial = false;
      if (side === "BUY") {
        let liveUsdt = NaN;
        try { const bals = await getBalances(subaccountId, credentials); liveUsdt = Number(bals["USDT"] ?? 0); } catch (_e) { /* unknown → no cap */ }
        if (Number.isFinite(liveUsdt)) {
          const budget = Math.max(0, liveUsdt * 0.999);
          const incomplete = conversionIncomplete.has(Number(i.customer_id));
          if (budget < BTC_MIN_BUY_USDT && incomplete) {
            console.log(`BUY ${i.intent_id}: only ${liveUsdt.toFixed(2)} USDT available and USDPC conversion incomplete — leaving pending`);
            await sb.from("order_intents").update({ note: `${i.note ?? ""} | waiting for USDPC liquidity (USDT ${liveUsdt.toFixed(2)})`.slice(0, 500) }).eq("intent_id", i.intent_id);
            continue;
          }
          let refPx = Number(i.limit_price) > 0 ? Number(i.limit_price) : 0;
          if (!(refPx > 0)) { try { refPx = Number(await getMarketPrice(pair)); } catch (_e) { refPx = 0; } }
          if (refPx > 0) {
            const maxQty = Math.floor((budget / refPx) * 1e8) / 1e8;
            if (maxQty < effQty) {
              console.log(`BUY ${i.intent_id}: qty capped to live USDT budget ${budget.toFixed(2)}: ${effQty} → ${maxQty} BTC`);
              effQty = maxQty;
              btcPartial = incomplete;
            }
          }
        }
      }
      // ── Cap a SELL to the BTC actually on the account (2026-11-13) ──────────────────────────────────────
      // The ledger carries a few satoshi more than VALR after fee rounding (49: +9 sat, 65: +70 sat), and VALR
      // rejects a sell for even 1 sat over "Insufficient Balance" — the R3 trend-exit sells for 49 and 65 failed
      // while 999 (ledger == VALR) filled. Sell min(ledger qty, live available), floored to 8 dp.
      if (side === "SELL") {
        let liveBtc = NaN;
        try { const bals = await getBalances(subaccountId, credentials); liveBtc = Number(bals["BTC"] ?? 0); } catch (_e) { /* unknown → no cap */ }
        if (Number.isFinite(liveBtc)) {
          const maxQty = Math.floor(liveBtc * 1e8) / 1e8;
          if (maxQty < effQty) {
            console.log(`SELL ${i.intent_id}: qty capped to live BTC balance: ${effQty} → ${maxQty} BTC`);
            effQty = maxQty;
          }
          if (!(effQty > 0)) {
            await sb.from("order_intents").update({ status: "skipped", note: `${i.note ?? ""} | no BTC on account to sell`.slice(0, 500) }).eq("intent_id", i.intent_id);
            continue;
          }
        }
      }
      const qtyStr = effQty.toFixed(8);
      // one VALR customerOrderId per attempt (an intent may need several buys across runs)
      const { count: priorBtcOrders } = await sb.from("exchange_orders").select("exchange_order_id", { count: "exact", head: true }).eq("intent_id", i.intent_id);
      if (side === "BUY" && Number(priorBtcOrders ?? 0) > 0) {
        // never stack buys: wait while an earlier order for this intent is still open, and don't chase dust
        const { count: openForIntent } = await sb.from("exchange_orders").select("exchange_order_id", { count: "exact", head: true }).eq("intent_id", i.intent_id).eq("status", "submitted");
        if (Number(openForIntent ?? 0) > 0) { console.log(`BUY ${i.intent_id}: earlier order still open — skipping this run`); continue; }
        const topUpUsdt = effQty * (Number(i.limit_price) > 0 ? Number(i.limit_price) : 0);
        const stillConverting = conversionIncomplete.has(Number(i.customer_id));
        // While the USDPC conversion is still trickling in, batch the top-ups (≥ 500 USDT each). Once it is complete
        // buy whatever is left: with pro-rata sharing a small client's last tranche is routinely below 500.
        if (topUpUsdt > 0 && topUpUsdt < 500 && stillConverting) { console.log(`BUY ${i.intent_id}: top-up ${topUpUsdt.toFixed(2)} USDT below 500 — waiting for more liquidity`); continue; }
        if (topUpUsdt > 0 && topUpUsdt < BTC_MIN_BUY_USDT) {
          await sb.from("order_intents").update({ status: "executed", note: `${i.note ?? ""} | residual ${topUpUsdt.toFixed(2)} USDT below the ${BTC_MIN_BUY_USDT} USDT minimum — left for the mop-up / next run`.slice(0, 500) }).eq("intent_id", i.intent_id);
          continue;
        }
      }
      const btcCoid = Number(priorBtcOrders ?? 0) === 0 ? i.intent_id : `${i.intent_id}-r${Number(priorBtcOrders) + 1}`;
      
      let orderBookPrice: string | null = null;
      let valrResp;
      
      if (isMarketOrder) {
        // --- MARKET ORDER PATH ---
        // VALR MARKET orders accept baseAmount (BTC) for both BUY and SELL
        // VALR automatically uses market price to determine quote amount
        console.log(`Placing MARKET ${side} order: ${qtyStr} BTC (intent ${i.intent_id})`);
        try {
          valrResp = await placeMarketOrder(
            pair,
            side,
            qtyStr,
            btcCoid,
            subaccountId,
            credentials
          );
        } catch (e) {
          const errMsg = e instanceof Error ? e.message : String(e);
          console.error("VALR MARKET order failed", e);
          
          await logAlert(
            sb,
            "ef_execute_orders",
            "error",
            `VALR MARKET order failed: ${errMsg}`,
            {
              customer_id: i.customer_id,
              intent_id: i.intent_id,
              side,
              pair,
              quantity: qtyStr,
              error: errMsg
            },
            org_id,
            i.customer_id
          );
          
          await sb.from("exchange_orders").insert({
            org_id,
            exchange_account_id,
            intent_id: i.intent_id,
            pair: "BTC/USDT",
            side,
            price: 0,
            qty: effQty,
            status: "error",
            raw: {
              error: errMsg,
              order_type: "MARKET"
            }
          });
          await sb.from("order_intents").update({
            status: "error",
            reason: `MARKET order failed: ${errMsg}`
          }).eq("intent_id", i.intent_id);
          errorCount++;
          continue;
        }
      } else {
        // --- LIMIT ORDER PATH (maker-first) ---
        // Price the LIMIT on OUR side of the book and submit postOnly:true so
        // VALR rests it as a MAKER. Pricing on the opposite side (best ask for
        // a BUY / best bid for a SELL) crosses the spread immediately and gets
        // matched as a TAKER — even though it's submitted via the LIMIT
        // endpoint — which costs roughly 2x the maker fee on BTCUSDT.
        //
        // Trade-off: a maker order may not fill quickly. The existing
        // ef_poll_orders + ef_market_fallback safety nets cancel any LIMIT
        // that's still open after 5 minutes (or 0.25% adverse price move) and
        // replace it with a MARKET order. We additionally fall straight
        // through to a MARKET here if VALR rejects the postOnly placement
        // (e.g. zero spread, book moved between fetch and place) so the
        // intent never strands.
        let isMakerOrder = true;
        try {
          const orderBook = await getOrderBook(pair);
          
          if (side === "BUY") {
            // BUY maker: rest at best BID
            if (!orderBook.Bids || orderBook.Bids.length === 0) {
              throw new Error("No bids available in order book");
            }
            orderBookPrice = orderBook.Bids[0].price;
            console.log(`BUY LIMIT (maker) order: using best bid price ${orderBookPrice}`);
          } else {
            // SELL maker: rest at best ASK
            if (!orderBook.Asks || orderBook.Asks.length === 0) {
              throw new Error("No asks available in order book");
            }
            orderBookPrice = orderBook.Asks[0].price;
            console.log(`SELL LIMIT (maker) order: using best ask price ${orderBookPrice}`);
          }
        } catch (obErr) {
          const obErrMsg = obErr instanceof Error ? obErr.message : String(obErr);
          console.error("Failed to fetch order book, falling back to intent price:", obErrMsg);
          await logAlert(
            sb,
            "ef_execute_orders",
            "warn",
            `Order book fetch failed, using intent price: ${obErrMsg}`,
            {
              customer_id: i.customer_id,
              intent_id: i.intent_id,
              side,
              pair,
              error: obErrMsg
            },
            org_id,
            i.customer_id
          );
          orderBookPrice = String(Math.round(Number(i.limit_price)));
        }
        
        try {
          // Never let a BUY exceed its budget: the intent was sized as qty × decision price (= the USDT actually
          // available). If the best bid is above that price, resting qty × bid would be rejected for insufficient
          // balance (all-in buys have no slack), so shrink the quantity to budget / bid instead.
          let limitQtyStr = qtyStr;
          if (side === "BUY" && Number(i.limit_price) > 0 && Number(orderBookPrice) > Number(i.limit_price)) {
            const budgetUsdt = effQty * Number(i.limit_price);
            const capped = Math.floor((budgetUsdt / Number(orderBookPrice)) * 1e8) / 1e8;
            if (capped > 0 && capped < effQty) {
              console.log(`BUY qty capped to budget: ${qtyStr} → ${capped} BTC (bid ${orderBookPrice} > intent ${i.limit_price})`);
              limitQtyStr = capped.toFixed(8);
            }
          }
          valrResp = await placeLimitOrder({
            side,
            pair,
            price: orderBookPrice,
            quantity: limitQtyStr,
            customerOrderId: btcCoid,
            timeInForce: "GTC",
            postOnly: true,
          }, subaccountId, credentials);
        } catch (e) {
          const errMsg = e instanceof Error ? e.message : String(e);
          const isRateLimit = errMsg.toLowerCase().includes("rate limit") || errMsg.includes("429");
          // postOnly rejections are expected when the book has zero spread or
          // moved between our snapshot and our submission. Treat any
          // non-rate-limit failure as a "fall through to MARKET" event rather
          // than a hard error — operationally the intent must still execute.
          if (isRateLimit) {
            console.error("VALR LIMIT order rate-limited", e);
            await logAlert(
              sb,
              "ef_execute_orders",
              "warn",
              `VALR LIMIT order rate-limited: ${errMsg}`,
              {
                customer_id: i.customer_id,
                intent_id: i.intent_id,
                side,
                pair,
                price: orderBookPrice,
                quantity: qtyStr,
                error: errMsg,
                rate_limited: true,
              },
              org_id,
              i.customer_id
            );
            await sb.from("exchange_orders").insert({
              org_id,
              exchange_account_id,
              intent_id: i.intent_id,
              pair: "BTC/USDT",
              side,
              price: Number(orderBookPrice),
              qty: effQty,
              status: "error",
              raw: { error: errMsg, order_type: "LIMIT", rate_limited: true },
            });
            await sb.from("order_intents").update({
              status: "error",
              reason: `LIMIT rate-limited: ${errMsg}`,
            }).eq("intent_id", i.intent_id);
            errorCount++;
            continue;
          }

          console.warn(`postOnly LIMIT placement failed, falling back to MARKET: ${errMsg}`);
          await logAlert(
            sb,
            "ef_execute_orders",
            "warn",
            `postOnly LIMIT placement failed; using MARKET fallback: ${errMsg}`,
            {
              customer_id: i.customer_id,
              intent_id: i.intent_id,
              side,
              pair,
              price: orderBookPrice,
              quantity: qtyStr,
              error: errMsg,
            },
            org_id,
            i.customer_id
          );

          isMakerOrder = false;
          try {
            valrResp = await placeMarketOrder(
              pair,
              side,
              qtyStr,
              btcCoid,
              subaccountId,
              credentials
            );
          } catch (mktErr) {
            const mktErrMsg = mktErr instanceof Error ? mktErr.message : String(mktErr);
            console.error("MARKET fallback also failed", mktErr);
            await logAlert(
              sb,
              "ef_execute_orders",
              "error",
              `MARKET fallback after postOnly rejection failed: ${mktErrMsg}`,
              {
                customer_id: i.customer_id,
                intent_id: i.intent_id,
                side,
                pair,
                quantity: qtyStr,
                limit_error: errMsg,
                market_error: mktErrMsg,
              },
              org_id,
              i.customer_id
            );
            await sb.from("exchange_orders").insert({
              org_id,
              exchange_account_id,
              intent_id: i.intent_id,
              pair: "BTC/USDT",
              side,
              price: 0,
              qty: effQty,
              status: "error",
              raw: {
                error: mktErrMsg,
                order_type: "MARKET",
                fallback_from: "LIMIT_postOnly",
                limit_error: errMsg,
              },
            });
            await sb.from("order_intents").update({
              status: "error",
              reason: `LIMIT+MARKET both failed: ${mktErrMsg}`,
            }).eq("intent_id", i.intent_id);
            errorCount++;
            continue;
          }
        }
        // Mark whether this run actually placed a maker LIMIT (vs MARKET fallback)
        // for the exchange_orders.raw bookkeeping below.
        (i as any)._isMakerOrder = isMakerOrder;
      }
      
      // --- RECORD ORDER IN DATABASE ---
      // Effective order type: MARKET intent OR a LIMIT-postOnly that was
      // rejected and fell back to MARKET above. The maker LIMIT case is the
      // common (and cheap) path; the fallback is recorded for audit.
      const effIsMarket = isMarketOrder || ((i as any)._isMakerOrder === false);
      const extId = valrResp?.orderId ?? valrResp?.id;
      const eo = await sb.from("exchange_orders").insert({
        org_id,
        exchange_account_id,
        intent_id: i.intent_id,
        ext_order_id: extId,
        pair: "BTC/USDT",
        side,
        price: effIsMarket ? 0 : Number(orderBookPrice),
        qty: effQty,
        status: "submitted",
        raw: {
          valr: valrResp,
          subaccountId,
          order_type: effIsMarket ? "MARKET" : "LIMIT",
          post_only: !effIsMarket,
          fallback_from: (!isMarketOrder && effIsMarket) ? "LIMIT_postOnly" : null,
          order_book_price: orderBookPrice,
          intent_price: i.limit_price,
        },
      });
      if (eo.error) {
        console.error(eo.error);
        await logAlert(
          sb,
          "ef_execute_orders",
          "error",
          `Failed to insert exchange_order: ${eo.error.message}`,
          {
            customer_id: i.customer_id,
            intent_id: i.intent_id,
            ext_order_id: extId,
            error: eo.error.message
          },
          org_id,
          i.customer_id
        );
        errorCount++;
        continue;
      }
      // Mark intent as executed (handed off to exchange) — or keep it pending for the un-funded remainder
      if (btcPartial && effQty < Number(i.amount)) {
        const rest = +(Number(i.amount) - effQty).toFixed(8);
        await sb.from("order_intents").update({ amount: rest, note: `${i.note ?? ""} | partial: ${effQty.toFixed(8)} BTC placed, ${rest.toFixed(8)} BTC awaiting USDPC liquidity`.slice(0, 500) }).eq("intent_id", i.intent_id);
      } else {
        await sb.from("order_intents").update({ status: "executed" }).eq("intent_id", i.intent_id);
      }
      successCount++;
    } catch (err) {
      console.error(`Order execution failed for intent ${i.intent_id}:`, err);
      await logAlert(
        sb,
        "ef_execute_orders",
        "error",
        `Order execution failed for intent ${i.intent_id}`,
        {
          customer_id: i.customer_id,
          intent_id: i.intent_id,
          trade_date: todayDate,
          error: err instanceof Error ? err.message : String(err)
        },
        org_id,
        i.customer_id
      );
      errorCount++;
    }
  }
  
  console.info(`ef_execute_orders: success=${successCount}, errors=${errorCount}`);
  
  // --- NEW: Initiate WebSocket monitoring for submitted orders ---
  if (successCount > 0) {
    try {
      // Get all submitted orders from today
      const { data: submittedOrders, error: ordersErr } = await sb
        .from("exchange_orders")
        .select("intent_id, exchange_account_id")
        .eq("org_id", org_id)
        .eq("status", "submitted")
        .gte("submitted_at", todayDate + "T00:00:00Z");

      if (!ordersErr && submittedOrders && submittedOrders.length > 0) {
        // Group orders by exchange_account_id to get subaccount_id
        const accountGroups = new Map<string, string[]>();
        
        for (const order of submittedOrders) {
          const accountId = order.exchange_account_id;
          if (!accountGroups.has(accountId)) {
            accountGroups.set(accountId, []);
          }
          accountGroups.get(accountId)!.push(order.intent_id);
        }

        // Launch WebSocket monitor for each subaccount (subaccount model only)
        for (const [accountId, orderIds] of accountGroups.entries()) {
          const { data: exAcc } = await sb
            .from("exchange_accounts")
            .select("subaccount_id, account_model")
            .eq("exchange_account_id", accountId)
            .single();

          const subaccountId = exAcc?.subaccount_id;

          // WebSocket monitoring only works for subaccount model currently
          if (subaccountId) {
            // Call WebSocket monitor Edge Function (non-blocking)
            const wsUrl = `${Deno.env.get("SUPABASE_URL")}/functions/v1/ef_valr_ws_monitor`;
            fetch(wsUrl, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${getServiceKey()}`,
              },
              body: JSON.stringify({
                order_ids: orderIds,
                subaccount_id: subaccountId,
              }),
            }).catch((err) => {
              console.warn("Failed to initiate WebSocket monitor:", err);
              // Non-critical: polling will handle as fallback
            });

            // Mark orders as WebSocket monitored
            await sb
              .from("exchange_orders")
              .update({
                ws_monitored_at: new Date().toISOString(),
                requires_polling: true, // Still require polling as safety net
              })
              .in("intent_id", orderIds);

            console.log(
              `ef_execute_orders: Initiated WebSocket monitoring for ${orderIds.length} orders (subaccount ${subaccountId.substring(0, 8)}...)`,
            );
          }
        }
      }
    } catch (wsErr) {
      console.warn("WebSocket monitor setup failed (non-critical):", wsErr);
      // Polling will handle as fallback
    }
  }
  
  return new Response("ok");
});
