import { getServiceKey } from "../_shared/supabaseKeys.ts";
// ef_poll_orders/index.ts
// Poll open VALR orders for each exchange_account and:
// 1) Update status (submitted / filled / cancelled)
// 2) If a LIMIT order is older than 5 minutes OR price moved > 0.25%
//    then cancel it and place a fallback MARKET order for the remaining qty.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { getBalances, getOrderSummaryByCustomerOrderId, getOrderStatusByCustomerOrderId, getOrderStatusById, getOrderSummaryById, cancelOrderById, placeMarketOrder, getFreshMarkPrice } from "./valrClient.ts";
import type { ValrRequestCredentials } from "./valrClient.ts";
import { logAlert } from "./alerting.ts";
import { resolveCustomerCredentials, toRequestCredentials } from "../_shared/valrCredentials.ts";
import { requireOrgAdminAuto, unauthorizedResponse } from "../_shared/adminAuth.ts";

// --- Supabase client (lth_pvr schema) ---
const supabaseUrl = Deno.env.get("SUPABASE_URL");
const supabaseKey = getServiceKey();
const supabase = createClient(supabaseUrl, supabaseKey, {
  db: {
    schema: "lth_pvr"
  }
});
const org_id = Deno.env.get("ORG_ID");

// --- Fallback config ---
const MAX_AGE_MS = 5 * 60 * 1000; // 5 minutes
const PRICE_MOVE_THRESHOLD = 0.0025; // 0.25%
const POLL_INTERVAL_MS = 10 * 1000; // 10 seconds

// Cache resolved credentials per exchange_account_id to avoid repeated vault lookups.
const credentialCache = new Map<string, { subaccountId: string | null; credentials: ValrRequestCredentials | null }>();

// --- Mop-up config (2026-11-07) ---
// 2026-12-08: 20 → 5. The hourly sweep no longer touches an all-in STH_CB client's USDT (it used to be the fallback
// for residue below 20), so customer 65's 12.68 USDT left after the R1 buy sat idle; VALR's BTCUSDT minimum is 0.52.
const MOPUP_MIN_USDT = 5;
// Never spend more than 5 % of what the intent has bought so far (anything bigger is not residue). 2026-12-08: the
// base used to be the LAST order's notional — after a staged buy that is a small slice, so customer 49's mop-up was
// capped at 104 USDT and 398 USDT stayed behind (the quantity had been planned at the signal close, 0.5 % above the
// prices actually paid).
const MOPUP_MAX_FRACTION = 0.05;

async function valrAvailableUsdt(subaccountId: string | null, credentials: ValrRequestCredentials | null): Promise<number> {
  const res = await getBalances(subaccountId, credentials);
  return Number(res["USDT"] ?? 0);
}

/**
 * After a BTC BUY fill: if the customer's STH_CB decision for that trade_date targets 100 % BTC and no buy intent is
 * still pending, spend the leftover USDT (the executor's 0.999 safety haircut) with one MARKET order by quote amount.
 */
// deno-lint-ignore no-explicit-any
async function mopUpResidualUsdt(o: any, subaccountId: string | null, credentials: ValrRequestCredentials | null): Promise<void> {
  const { data: intent } = await supabase.from("order_intents").select("customer_id, trade_date, status, org_id, exchange_account_id").eq("intent_id", o.intent_id).maybeSingle();
  if (!intent || intent.status === "pending") return;
  const { data: dec } = await supabase.schema("sth_cb").from("decisions_daily").select("target_alloc, action")
    .eq("customer_id", intent.customer_id).eq("trade_date", intent.trade_date).maybeSingle();
  if (!dec || dec.action !== "BUY" || Number(dec.target_alloc) < 0.999) return;   // only all-in STH_CB targets
  const { count: pendingBuys } = await supabase.from("order_intents").select("intent_id", { count: "exact", head: true })
    .eq("customer_id", intent.customer_id).eq("status", "pending").or("and(pair.eq.BTC/USDT,side.eq.BUY),reason.eq.usdpc_prebuy_convert");
  if (Number(pendingBuys ?? 0) > 0) return;                                          // the executor still has work for this customer
  const { count: openOrders } = await supabase.from("exchange_orders").select("exchange_order_id", { count: "exact", head: true })
    .eq("intent_id", o.intent_id).eq("status", "submitted");
  if (Number(openOrders ?? 0) > 0) return;
  const available = await valrAvailableUsdt(subaccountId, credentials);
  // everything this intent has bought so far (all its orders), in USDT
  let notional = 0;
  {
    const { data: eos } = await supabase.from("exchange_orders").select("exchange_order_id").eq("intent_id", o.intent_id);
    const ids = (eos ?? []).map((r: { exchange_order_id: string }) => r.exchange_order_id);
    if (ids.length) {
      const { data: fills } = await supabase.from("order_fills").select("qty, price").in("exchange_order_id", ids);
      notional = (fills ?? []).reduce((s: number, f: { qty: number; price: number }) => s + Number(f.qty) * Number(f.price), 0);
    }
  }
  const spend = Math.floor(Math.min(available - 0.05, notional > 0 ? notional * MOPUP_MAX_FRACTION : available) * 100) / 100;
  if (spend < MOPUP_MIN_USDT) return;
  const coid = `${o.intent_id}-m`;
  const resp = await placeMarketOrder("BTCUSDT", "BUY", String(spend), coid, subaccountId, credentials); // BUY → quoteAmount in this client
  await supabase.from("exchange_orders").insert({
    org_id: o.org_id, exchange_account_id: o.exchange_account_id, intent_id: o.intent_id,
    ext_order_id: resp?.orderId ?? resp?.id, pair: "BTC/USDT", side: "BUY", price: 0, qty: 0,
    status: "submitted", raw: { valr: resp, subaccountId, order_type: "MARKET", mop_up: true, quote_usdt: spend, customer_order_id: coid },
  });
  console.log(`ef_poll_orders: mop-up MARKET BUY ${spend} USDT for customer ${intent.customer_id} (intent ${o.intent_id})`);
}

Deno.serve(async (req: Request)=>{
  // 2026-11-05 hardening: deployed --no-verify-jwt, so authorise every caller here (secret key or org admin).
  const __caller = await requireOrgAdminAuto(req);
  if (!__caller.ok) return unauthorizedResponse(__caller);
  console.log("ef_poll_orders: Starting single-pass polling");
  
  // --- Support for targeted polling ---
  // Query parameters can specify specific order_ids for targeted polling
  const url = new URL(req.url);
  const targetOrderIdsParam = url.searchParams.get("order_ids");
  const targetOrderIds = targetOrderIdsParam ? targetOrderIdsParam.split(",") : null;

  // 1) Load open exchange_orders requiring polling
  let query = supabase
    .from("exchange_orders")
    .select(
      `
      exchange_order_id,
      org_id,
      exchange_account_id,
      intent_id,
      ext_order_id,
      pair,
      side,
      price,
      qty,
      status,
      submitted_at,
      ws_monitored_at,
      last_polled_at,
      poll_count,
      raw
    `,
    )
    .eq("status", "submitted");

  // If specific order_ids provided (targeted polling), filter to those
  if (targetOrderIds && targetOrderIds.length > 0) {
    query = query.in("intent_id", targetOrderIds);
    console.log(`ef_poll_orders: Targeted polling for ${targetOrderIds.length} specific orders`);
  } else {
    console.log("ef_poll_orders: Polling all submitted orders");
  }

  const { data: orders, error } = await query;

  if (error) {
    console.error("ef_poll_orders: failed to load exchange_orders", error);
    return new Response(JSON.stringify({
      error: "failed to load exchange_orders"
    }), {
      status: 500
    });
  }
  
  if (!orders || orders.length === 0) {
    console.log("ef_poll_orders: No orders to poll");
    return new Response(JSON.stringify({
      success: true,
      processed: 0,
      message: "No orders requiring polling"
    }), {
      status: 200
    });
  }

  console.log(`ef_poll_orders: Found ${orders.length} orders to poll`);

  let processed = 0;
  for (const o of (orders ?? [])){

    // Look up VALR credentials for this exchange_account_id.
    // We need the customer_id to resolve credentials from vault.
    let subaccountId: string | null = null;
    let credentials: ValrRequestCredentials | null = null;

    if (credentialCache.has(o.exchange_account_id)) {
      const cached = credentialCache.get(o.exchange_account_id)!;
      subaccountId = cached.subaccountId;
      credentials = cached.credentials;
    } else {
      // Find customer_id for this exchange_account via order_intents
      const { data: intent } = await supabase
        .from("order_intents")
        .select("customer_id")
        .eq("intent_id", o.intent_id)
        .limit(1)
        .single();

      if (!intent?.customer_id) {
        console.warn(`ef_poll_orders: no customer_id found for intent_id=${o.intent_id}, skipping`);
        continue;
      }

      try {
        const creds = await resolveCustomerCredentials(supabase, intent.customer_id);
        subaccountId = creds.subaccountId;
        credentials = toRequestCredentials(creds);
        credentialCache.set(o.exchange_account_id, { subaccountId, credentials });
      } catch (credErr) {
        console.error(`ef_poll_orders: credential resolution failed for customer ${intent.customer_id}:`, credErr);
        continue;
      }
    }

    const pair = o.pair;
    const side = o.side.toUpperCase();
    // deno-lint-ignore no-explicit-any
    const normaliseStatus = (st: any) => {
      const orig = Number(st?.originalQuantity ?? o.qty ?? 0);
      const remaining = Number(st?.remainingQuantity ?? orig);
      return {
        ...st,
        orderStatusType: st?.orderStatusType ?? st?.orderStatus ?? "Placed",
        originalQuantity: orig,
        totalExecutedQuantity: Math.max(0, orig - remaining),
        _fromStatusRoute: true,
      };
    };
    // deno-lint-ignore no-explicit-any
    let summary: any;
    try {
      if (o.ext_order_id) {
        // Preferred: VALR orderId is unique. customerOrderId (= intent_id) is reused by a LIMIT and its MARKET
        // replacement, so lookups by customerOrderId can return the wrong (earlier, cancelled) order.
        summary = normaliseStatus(await getOrderStatusById(o.ext_order_id, pair, subaccountId, credentials));
      } else {
        try {
          summary = await getOrderSummaryByCustomerOrderId(o.intent_id, pair, subaccountId, credentials);
        } catch (_openErr) {
          // history/summary only serves COMPLETED orders (400 "Invalid Order" while open)
          summary = normaliseStatus(await getOrderStatusByCustomerOrderId(o.intent_id, pair, subaccountId, credentials));
        }
      }
    } catch (err) {
      console.error(`ef_poll_orders: VALR poll failed for order ${o.ext_order_id ?? o.intent_id}`, err);
      await logAlert(
        supabase,
        "ef_poll_orders",
        "warn",
        `Failed to fetch order status from VALR`,
        {
          intent_id: o.intent_id,
          exchange_order_id: o.exchange_order_id,
          ext_order_id: o.ext_order_id,
          error: err instanceof Error ? err.message : String(err),
        },
        org_id
      );
      continue;
    }

    let last = Array.isArray(summary) ? summary[0] : summary;
    if (!last) {
      console.warn(`ef_poll_orders: no VALR summary returned for intent_id=${o.intent_id}`);
      continue;
    }
    // Status route says the order is finished → the summary route (fees, executed qty) now works; prefer it.
    if (last._fromStatusRoute && (/cancel|expired|filled|failed/i.test(String(last.orderStatusType)))) {
      try {
        const s2 = o.ext_order_id
          ? await getOrderSummaryById(o.ext_order_id, pair, subaccountId, credentials)
          : await getOrderSummaryByCustomerOrderId(o.intent_id, pair, subaccountId, credentials);
        const l2 = Array.isArray(s2) ? s2[0] : s2;
        if (l2 && (!o.ext_order_id || String(l2.orderId ?? l2.id ?? o.ext_order_id) === String(o.ext_order_id))) last = l2;
      } catch (_) { /* keep the status-route view */ }
    }

    const valrStatus = last.orderStatusType || last.orderStatus || last.status || "";
    // Any cancelled-with-executed-qty outcome: IOC USDPC chunks exceeding maker depth ("Cancelled"), and BTC MARKET
    // orders that hit VALR's slippage band ("Partially Filled and Cancelled Due To Slippage" — customer 49's 1.654 BTC
    // trend-exit sell on 2026-11-13 filled 1.0037 and cancelled 0.6504). Book the executed part as a fill; for BTC
    // orders re-open the intent with the remainder so ef_execute_orders places the next order.
    const isConversion = Boolean(o.raw?.usdpc_conversion);
    // Price-capped IOC slice of a large BTC order (ef_execute_orders phase 2): final at VALR when placed; the executor
    // owns the intent's remaining amount. Here we only book what filled — no fallback, no re-queue, no intent error.
    const isSlice = Boolean(o.raw?.btc_slice);
    const executedTotal = Number(last.totalExecutedQuantity ?? (Number(last.originalQuantity ?? 0) - Number(last.remainingQuantity ?? last.originalQuantity ?? 0)));
    // IOC chunks that outran the book come back "Expired"; any finished order that executed something is a fill,
    // whatever VALR calls the unfilled part (an IOC with a partial match may also be reported as Failed)
    const isCancelledStatus = /cancel|expired/i.test(String(valrStatus)) || (/fail/i.test(String(valrStatus)) && executedTotal > 0);
    const partialCancelled = isCancelledStatus && executedTotal > 0;
    if (partialCancelled && !(Number(last.totalExecutedQuantity) > 0)) last = { ...last, totalExecutedQuantity: executedTotal };
    let newStatus = o.status ?? "submitted";
    if (isCancelledStatus) newStatus = partialCancelled ? "filled" : "cancelled";
    else if (valrStatus === "Filled") newStatus = "filled";
    else if (valrStatus === "Failed") newStatus = "rejected";
    else newStatus = "submitted";

    // Prepare merged raw payload
    const mergedRaw = {
      ...o.raw ?? {},
      valr: {
        ...o.raw?.valr ?? {},
        id: last.orderId ?? last.id,
        customerOrderId: last.customerOrderId,
        orderStatusType: valrStatus,
        ...last
      },
      valrLast: last
    };

    // Generate alert if order was rejected by VALR
    // A rejected USDPC conversion chunk (no depth / slippage band) is expected; ef_execute_orders owns that intent and retries.
    if (newStatus === "rejected" && o.status !== "rejected" && !isConversion && !isSlice) {
      const failedReason = last.failedReason || "Unknown reason";
      await logAlert(
        supabase,
        "ef_poll_orders",
        "error",
        `Order rejected by VALR: ${failedReason}`,
        {
          intent_id: o.intent_id,
          exchange_order_id: o.exchange_order_id,
          ext_order_id: o.ext_order_id,
          pair: o.pair,
          side: o.side,
          qty: o.qty,
          price: o.price,
          failed_reason: failedReason,
          valr_status: valrStatus
        },
        org_id
      );
      console.log(`ef_poll_orders: order ${o.exchange_order_id} rejected by VALR - ${failedReason}`);
    }

    // ------------------------------------------------------------------
    // 2. Fallback logic: if still submitted AND not already a fallback
    // ------------------------------------------------------------------
    const isFallbackMarket = Boolean(o.raw?.fallbackFrom);
    if (newStatus === "submitted" && !isFallbackMarket && !isSlice) {
      const submittedAt = o.submitted_at ? new Date(o.submitted_at) : null;
      const ageMs = submittedAt ? Date.now() - submittedAt.getTime() : 0;
      let shouldFallback = false;
      let marketPrice = null;

      // (a) Age condition
      if (ageMs >= MAX_AGE_MS) {
        shouldFallback = true;
        console.log(`ef_poll_orders: order ${o.exchange_order_id} older than 5 minutes – converting to market`);
        await logAlert(
          supabase,
          "ef_poll_orders",
          "warn",
          `Order exceeding 5min timeout, triggering market order fallback`,
          {
            intent_id: o.intent_id,
            exchange_order_id: o.exchange_order_id,
            ext_order_id: o.ext_order_id,
            age_minutes: Math.round(ageMs / 60000),
            side,
            pair
          },
          org_id
        );
      } else {
        // (b) Price move condition — against VALR's MARK price, which tracks the global BTC price. Until 2026-12-08
        // this compared the limit with the LAST TRADE, which on VALR's BTC/USDT is often minutes old: 11 of 34 limit
        // orders were replaced by a MARKET order within 2–9 s although the market had not moved, and a real move
        // could go unnoticed until the 5-minute timeout. No fresh mark → skip this pass (the timeout still applies).
        try {
          const mark = await getFreshMarkPrice(pair);
          const limitPrice = Number(o.price);
          if (mark != null && limitPrice > 0) {
            marketPrice = mark;
            const relMove = Math.abs(mark - limitPrice) / limitPrice;
            if (relMove >= PRICE_MOVE_THRESHOLD) {
              shouldFallback = true;
              console.log(`ef_poll_orders: order ${o.exchange_order_id} mark price ${mark} is ${(relMove * 100).toFixed(3)}% from the limit ${limitPrice} – converting to market`);
            }
          }
        } catch (err) {
          console.error("ef_poll_orders: failed to fetch market price for fallback check", err);
        }
      }

      if (shouldFallback) {
        const originalQty = Number(last.originalQuantity ?? o.qty ?? 0);
        const executedQty = Number(last.totalExecutedQuantity ?? 0);
        const remainingQty = originalQty - executedQty;

        if (remainingQty > 0) {
          // 2.0 ATOMIC CLAIM — make the market fallback idempotent under
          // concurrency. A single conditional UPDATE flips the row out of
          // 'submitted'; PostgreSQL guarantees only ONE caller can match a
          // still-'submitted' row, so if multiple fallback workers run in the
          // same window (the six 10s-offset poll crons) exactly one proceeds
          // and the rest get 0 rows back and skip. This is what lets us run the
          // fallback at high cadence without ever double-converting an order.
          // We claim into 'cancelled_for_market' (an existing allowed status,
          // already excluded from the 'submitted' queries) so no schema change
          // is needed; the row settles to 'cancelled' on success or reverts to
          // 'submitted' on failure.
          const { data: claimRows, error: claimErr } = await supabase
            .from("exchange_orders")
            .update({ status: "cancelled_for_market", last_polled_at: new Date().toISOString() })
            .eq("exchange_order_id", o.exchange_order_id)
            .eq("status", "submitted")
            .select("exchange_order_id");
          if (claimErr) {
            console.error(`ef_poll_orders: fallback claim failed for ${o.exchange_order_id}`, claimErr);
            continue;
          }
          if (!claimRows || claimRows.length === 0) {
            // Another worker already claimed this order for fallback — skip.
            continue;
          }

          // 2.0b BOOK THE ALREADY-EXECUTED (PARTIAL) FILL before cancelling.
          // The fallback MARKET order below only covers `remainingQty`, so any
          // portion of the LIMIT that already filled (executedQty > 0) would be
          // lost from the ledger and understate the customer's balance if we
          // simply cancel it. Book the executed portion here, keyed/idempotent
          // on exchange_order_id exactly like the normal fill path (§4). VALR's
          // totalFee reflects only the executed portion, so it is the correct
          // fee for the partial.
          if (executedQty > 0) {
            const { data: existingPartial } = await supabase
              .from("order_fills")
              .select("fill_id")
              .eq("exchange_order_id", o.exchange_order_id);
            if (!existingPartial || existingPartial.length === 0) {
              const partialPrice = Number(last.averagePrice || last.price || o.price);
              const partialFee = Number(last.totalFee || 0);
              const partialFeeCcy = last.feeCurrency || (side === "BUY" ? "BTC" : "USDT");
              const partialTs = last.orderUpdatedAt || last.orderCreatedAt || new Date().toISOString();
              const { error: partialErr } = await supabase.from("order_fills").insert({
                org_id: o.org_id,
                exchange_order_id: o.exchange_order_id,
                trade_ts: partialTs,
                price: partialPrice,
                qty: executedQty,
                fee_asset: partialFeeCcy,
                fee_qty: partialFee,
                raw: last,
              });
              if (partialErr) {
                console.error(`ef_poll_orders: failed to book partial fill for ${o.exchange_order_id}`, partialErr);
                await logAlert(
                  supabase,
                  "ef_poll_orders",
                  "error",
                  `Failed to book partial fill before market fallback`,
                  {
                    intent_id: o.intent_id,
                    exchange_order_id: o.exchange_order_id,
                    executed_qty: executedQty,
                    price: partialPrice,
                    error: partialErr.message,
                  },
                  org_id,
                );
              } else {
                console.log(`ef_poll_orders: booked partial fill ${executedQty} @ ${partialPrice} for ${o.exchange_order_id} before fallback`);
              }
            }
          }

          // 2.a Cancel the stale LIMIT order on VALR. If the cancel fails the order is still on the book, so placing
          //     the MARKET replacement would be rejected ("Duplicate customer order id") or double-buy — revert the
          //     claim and retry on the next pass instead.
          const valrOrderId = last.orderId ?? last.id ?? o.ext_order_id;
          try {
            await cancelOrderById(valrOrderId, pair, subaccountId, credentials);
          } catch (err) {
            console.error(`ef_poll_orders: failed to cancel stale limit order ${valrOrderId}`, err);
            await logAlert(
              supabase,
              "ef_poll_orders",
              "error",
              `Failed to cancel stale limit order`,
              {
                intent_id: o.intent_id,
                exchange_order_id: o.exchange_order_id,
                ext_order_id: valrOrderId,
                error: err instanceof Error ? err.message : String(err)
              },
              org_id
            );
            await supabase.from("exchange_orders").update({ status: "submitted" }).eq("exchange_order_id", o.exchange_order_id).eq("status", "cancelled_for_market");
            continue;
          }

          // 2.a2 Now that the LIMIT is cancelled, VALR's history summary carries the FINAL executed quantity and its
          //      fee. The open-order status route used above has no fee field, so the partial fill booked in 2.0b had
          //      fee 0 (customer 999, 2026-12-08: 0.03262918 BTC maker fill, 0.00002284 BTC fee missing → the ledger
          //      held 2,284 sats more than VALR). Correct the fill — and the remainder, in case more filled while we
          //      were cancelling.
          let remQty = remainingQty;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              await new Promise((r) => setTimeout(r, 350));
              const s2 = await getOrderSummaryById(valrOrderId, pair, subaccountId, credentials);
              const l2 = Array.isArray(s2) ? s2[0] : s2;
              if (!l2) continue;
              const finalQty = Number(l2.totalExecutedQuantity ?? 0);
              const finalFee = Number(l2.totalFee ?? 0);
              if (finalQty > 0) {
                const fillPatch = {
                  price: Number(l2.averagePrice || l2.originalPrice || o.price),
                  qty: finalQty,
                  fee_asset: l2.feeCurrency || (side === "BUY" ? "BTC" : "USDT"),
                  fee_qty: finalFee,
                  raw: l2,
                };
                const { data: bookedFill } = await supabase.from("order_fills").select("fill_id").eq("exchange_order_id", o.exchange_order_id).limit(1);
                if (bookedFill?.length) {
                  await supabase.from("order_fills").update(fillPatch).eq("fill_id", bookedFill[0].fill_id);
                } else {
                  await supabase.from("order_fills").insert({ org_id: o.org_id, exchange_order_id: o.exchange_order_id, trade_ts: l2.orderUpdatedAt || l2.orderCreatedAt || new Date().toISOString(), ...fillPatch });
                }
                if (finalQty !== executedQty || finalFee > 0) console.log(`ef_poll_orders: partial fill for ${o.exchange_order_id} finalised from summary — qty ${executedQty} → ${finalQty}, fee ${finalFee} ${fillPatch.fee_asset}`);
              }
              remQty = Math.max(0, originalQty - Math.max(executedQty, finalQty));
              break;
            } catch (_sumErr) { /* summary not ready yet — retry */ }
          }
          if (remQty < 1e-8) {
            // the LIMIT filled completely while we were cancelling it — nothing left for a MARKET order
            await supabase.from("exchange_orders").update({
              status: "filled", updated_at: new Date().toISOString(), last_polled_at: new Date().toISOString(),
              poll_count: (o.poll_count ?? 0) + 1, requires_polling: false, raw: mergedRaw,
            }).eq("exchange_order_id", o.exchange_order_id);
            processed++;
            continue;
          }

          // 2.b Place a MARKET order for the remaining quantity
          const usePrice = marketPrice ?? Number(last.price ?? o.price ?? 0);
          let amount;
          if (side === "BUY") {
            // BUY: amount is quote (USDT). Cap at the remaining budget (qty × the price the LIMIT rested at, which
            // ef_execute_orders already bounded to the available USDT) so a price rise since placement never asks
            // VALR for more USDT than the account holds.
            const placedPx = Number(o.price ?? 0);
            const budgetPx = placedPx > 0 ? Math.min(usePrice, placedPx) : usePrice;
            amount = (remQty * budgetPx).toFixed(2);
          } else {
            // SELL: amount is base (BTC)
            amount = remQty.toString();
          }

          try {
            const marketOrder = await placeMarketOrder(pair, side, amount, o.intent_id, subaccountId, credentials);

            const { error: insertError } = await supabase.from("exchange_orders").insert({
              org_id: o.org_id,
              exchange_account_id: o.exchange_account_id,
              intent_id: o.intent_id,
              ext_order_id: marketOrder.id,
              pair,
              side,
              price: usePrice,
              qty: remQty,
              status: "submitted",
              submitted_at: new Date().toISOString(),
              raw: {
                fallbackFrom: o.ext_order_id,
                valr: marketOrder
              }
            });
            if (insertError) {
              console.error("ef_poll_orders: failed to insert fallback market order", insertError);
            }
          } catch (err) {
            // Placement failed after we already claimed (and cancelled) the
            // LIMIT. Revert the claim to 'submitted' so a later pass retries —
            // the LIMIT is already cancelled on VALR so the funds are freed and
            // the retry re-places the MARKET cleanly. Without this the order
            // would strand in 'cancelling' and never convert.
            await supabase.from("exchange_orders")
              .update({ status: "submitted", last_polled_at: new Date().toISOString() })
              .eq("exchange_order_id", o.exchange_order_id);
            console.error("ef_poll_orders: failed to place fallback market order", err);
            await logAlert(
              supabase,
              "ef_poll_orders",
              "critical",
              `Market order fallback failed after cancelling limit order`,
              {
                intent_id: o.intent_id,
                exchange_order_id: o.exchange_order_id,
                original_ext_order_id: o.ext_order_id,
                remaining_qty: remQty,
                side,
                pair,
                error: err instanceof Error ? err.message : String(err)
              },
              org_id
            );
          }

          // 2.c Mark the original limit order as cancelled locally
          const { error: updateOldError } = await supabase.from("exchange_orders").update({
            status: "cancelled",
            updated_at: new Date().toISOString(),
            last_polled_at: new Date().toISOString(),
            poll_count: (o.poll_count ?? 0) + 1,
            requires_polling: false, // Order complete
            raw: mergedRaw
          }).eq("exchange_order_id", o.exchange_order_id);
          if (updateOldError) {
            console.error("ef_poll_orders: failed to mark original limit order as cancelled", updateOldError);
          }
          processed++;
          continue;
        }
      }
    }

    // ------------------------------------------------------------------
    // 3. Normal status update (no fallback triggered)
    // ------------------------------------------------------------------
    if (newStatus !== o.status || !o.raw?.valrLast || o.raw?.valrLast?.orderUpdatedAt !== last.orderUpdatedAt) {
      const requiresMorePolling = newStatus === "submitted"; // Only keep polling if still open
      
      const { error: updateError } = await supabase.from("exchange_orders").update({
        status: newStatus,
        ...(partialCancelled ? { qty: executedTotal } : {}),
        updated_at: new Date().toISOString(),
        last_polled_at: new Date().toISOString(),
        poll_count: (o.poll_count ?? 0) + 1,
        requires_polling: requiresMorePolling,
        raw: partialCancelled ? { ...mergedRaw, partial_cancelled: true, original_qty: o.qty, executed_qty: executedTotal } : mergedRaw
      }).eq("exchange_order_id", o.exchange_order_id);
      if (updateError) {
        console.error(`ef_poll_orders: failed to update exchange_order_id=${o.exchange_order_id}`, updateError);
        continue;
      }
      
      // Update intent status when order is rejected (a rejected USDPC *sweep* is also closed as error so it is
      // visible and the next hourly sweep creates a fresh intent; pre-buy conversions stay owned by the executor)
      if (newStatus === "rejected" && !isSlice && (!isConversion || o.raw?.reason === "usdpc_sweep")) {
        const { error: intentError } = await supabase.from("order_intents").update({
          status: "error",
          ...(isConversion ? { note: `sweep rejected by VALR: ${last.failedReason || "unknown"}` } : {}),
        }).eq("intent_id", o.intent_id);
        if (intentError) {
          console.error(`ef_poll_orders: failed to update intent ${o.intent_id} to error`, intentError);
        }
      }
      
      if (!requiresMorePolling) {
        console.log(`ef_poll_orders: order ${o.exchange_order_id} complete (${newStatus}), stopped polling`);
      }
    }
    
    // ------------------------------------------------------------------
    // 4. Create fill record if order is filled (run regardless of status change)
    // ------------------------------------------------------------------
    if (newStatus === "filled" && last.totalExecutedQuantity && Number(last.totalExecutedQuantity) > 0) {
      // Check if fill record already exists (idempotent)
      const { data: existingFills } = await supabase
        .from("order_fills")
        .select("fill_id")
        .eq("exchange_order_id", o.exchange_order_id);
      
      if (!existingFills || existingFills.length === 0) {
        // Extract fill details from VALR summary
        const fillQty = Number(last.totalExecutedQuantity);
        const fillPrice = Number(last.averagePrice || last.price || o.price);
        const feeQty = Number(last.totalFee || 0);
        const feeCurrency = last.feeCurrency || (side === "BUY" ? "BTC" : "USDT");
        
        // Use order creation time as trade timestamp (VALR doesn't provide exact fill time in summary)
        const tradeTs = last.orderCreatedAt || last.orderUpdatedAt || new Date().toISOString();
        
        const { error: fillErr } = await supabase.from("order_fills").insert({
          org_id: o.org_id,
          exchange_order_id: o.exchange_order_id,
          trade_ts: tradeTs,
          price: fillPrice,
          qty: fillQty,
          fee_asset: feeCurrency,
          fee_qty: feeQty,
          raw: last,
        });
        
        if (fillErr) {
          console.error(`ef_poll_orders: failed to insert fill for order ${o.exchange_order_id}`, fillErr);
          await logAlert(
            supabase,
            "ef_poll_orders",
            "error",
            `Failed to create fill record for filled order`,
            {
              intent_id: o.intent_id,
              exchange_order_id: o.exchange_order_id,
              ext_order_id: o.ext_order_id,
              error: fillErr.message
            },
            org_id
          );
        } else {
          console.log(`ef_poll_orders: created fill record for order ${o.exchange_order_id} (qty=${fillQty}, price=${fillPrice})`);
          // BTC order partially cancelled (slippage band): hand the unfilled remainder back to the executor as a
          // pending intent; it re-sizes to the live balance and places the next order with a fresh customerOrderId.
          if (partialCancelled && !isConversion && !isSlice && String(pair).replace("/", "").toUpperCase() === "BTCUSDT") {
            const remaining = Math.floor((Number(o.raw?.original_qty ?? o.qty ?? 0) - fillQty) * 1e8) / 1e8;
            if (remaining > 0.00001) {
              const { data: intentRow } = await supabase.from("order_intents").select("note, status, amount").eq("intent_id", o.intent_id).maybeSingle();
              // A staged buy keeps its intent `pending` with the quantity still waiting for USDPC → USDT. ADD this
              // order's unfilled part to it — overwriting dropped 0.8627 BTC of customer 49's R1 buy on 2026-12-08
              // (the intent was closed after 0.029 BTC and 21,724 USDT sat idle).
              const stillOpen = String(intentRow?.status ?? "") === "pending" ? Number(intentRow?.amount ?? 0) : 0;
              const newAmount = Math.floor((stillOpen + remaining) * 1e8) / 1e8;
              await supabase.from("order_intents").update({
                status: "pending",
                amount: newAmount,
                note: `${intentRow?.note ?? ""} | ${fillQty} filled, ${remaining} re-queued after slippage cancel${stillOpen > 0 ? ` (+${stillOpen} still awaiting funding = ${newAmount})` : ""}`.slice(0, 500),
              }).eq("intent_id", o.intent_id);
              console.log(`ef_poll_orders: intent ${o.intent_id} re-opened for ${newAmount} BTC (${remaining} unfilled${stillOpen > 0 ? ` + ${stillOpen} awaiting funding` : ""})`);
            }
          }
          // ── Mop-up (2026-11-07): the executor sizes buys at 0.999 × USDT so a MARKET fallback can never be rejected
          //    for insufficient balance; the 0.1 % residue is spent here with one small MARKET order (quote amount, so it
          //    cannot exceed the balance) — only for all-in STH_CB targets, only once the intent has no buy pending.
          if (side === "BUY" && String(pair).replace("/", "").toUpperCase() === "BTCUSDT" && !o.raw?.mop_up && !isConversion) {
            try { await mopUpResidualUsdt(o, subaccountId, credentials); } catch (muErr) { console.warn(`ef_poll_orders: mop-up skipped for intent ${o.intent_id}:`, muErr instanceof Error ? muErr.message : String(muErr)); }
          }
        }
      }
    }
    
    processed++;
  }

  console.log(`ef_poll_orders: Completed polling ${processed} orders`);

  return new Response(JSON.stringify({
    success: true,
    processed: processed,
    message: `Polled ${processed} orders`
  }), {
    status: 200
  });
});
