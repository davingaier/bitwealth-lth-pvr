// ef_fetch_usdpc_price — daily USDPC/USDT valuation price.
//
// Takes ONE observation of the USDPC/USDT market from VALR's public market summary (bid/ask mid when the quote is
// two-sided and tight, otherwise the last trade) and stores, for today's date in lth_pvr.usdpc_prices_daily:
//   raw_price_usd  — that observation (+ bid / ask / last / basis for audit)
//   price_usd      — the valuation price = median of the last 7 daily observations.
// price_usd is the source of truth for valuing USDPC holdings in NAV (ef_post_ledger_and_balances,
// ef_revalue_usdpc_nav). Until 2026-12-08 it was the raw last trade, which is noise on this pair (see
// _shared/usdpc_price.ts); the executor's sell floor keeps using the raw observations.
//
// Resilience: if the live fetch fails, we DO NOT block — we fall back to the most
// recent known observation (carrying it forward to today) and raise a warn alert. The
// trading pipeline must never stall on a missing stablecoin price.
//
// Cron: daily, early (before the trading window). Deploy with --no-verify-jwt.

import { getServiceClient, yyyymmdd } from "./client.ts";
import { loadUsdpcConfig } from "../_shared/usdpc.ts";
import { logAlert } from "../_shared/alerting.ts";
import { requireOrgAdminAuto, unauthorizedResponse } from "../_shared/adminAuth.ts";
import { usdpcObservation, usdpcValuation } from "../_shared/usdpc_price.ts";

const VALUATION_WINDOW = 7;
const DEVIATION_ALERT = 0.03;   // today's observation this far from the prior median → tell the operator

Deno.serve(async (req) => {
  // 2026-11-05 hardening: deployed --no-verify-jwt, so authorise every caller here (secret key or org admin).
  const __caller = await requireOrgAdminAuto(req);
  if (!__caller.ok) return unauthorizedResponse(__caller);
  const sb = getServiceClient();
  const today = yyyymmdd(new Date());

  const cfg = await loadUsdpcConfig(sb);

  // observations from before today, newest first
  const { data: histRows } = await sb
    .schema("lth_pvr")
    .from("usdpc_prices_daily")
    .select("date, price_usd, raw_price_usd")
    .lt("date", today)
    .order("date", { ascending: false })
    .limit(VALUATION_WINDOW - 1);
  // deno-lint-ignore no-explicit-any
  const hist = ((histRows ?? []) as any[]).map((h) => Number(h.raw_price_usd ?? h.price_usd)).filter((x) => Number.isFinite(x) && x > 0);

  let observed: number | null = null;
  let basis = "last";
  let source = "valr";
  let bid: number | null = null, ask: number | null = null, lastTrade: number | null = null;

  try {
    const pairCode = String(cfg.pair).replace("/", "").toUpperCase();
    const r = await fetch(`https://api.valr.com/v1/public/${pairCode}/marketsummary`);
    if (!r.ok) throw new Error(`VALR marketsummary ${r.status}`);
    const j = await r.json();
    bid = Number(j?.bidPrice) > 0 ? Number(j.bidPrice) : null;
    ask = Number(j?.askPrice) > 0 ? Number(j.askPrice) : null;
    lastTrade = Number(j?.lastTradedPrice) > 0 ? Number(j.lastTradedPrice) : (Number(j?.markPrice) > 0 ? Number(j.markPrice) : null);
    const o = usdpcObservation({ bid: bid ?? 0, ask: ask ?? 0, last: lastTrade ?? 0 });
    if (!o) throw new Error("market summary has no usable price");
    observed = o.price;
    basis = o.basis;
  } catch (e) {
    // Live fetch failed — carry forward the last known observation.
    const lastPrice = hist[0];
    if (Number.isFinite(lastPrice) && lastPrice > 0) {
      observed = lastPrice;
      basis = "carry_forward";
      source = "carry_forward";
      await logAlert(
        sb,
        "ef_fetch_usdpc_price",
        "warn",
        `USDPC price fetch failed; carried forward last-known price ${lastPrice}`,
        { pair: cfg.pair, last_known: lastPrice, last_date: histRows?.[0]?.date, error: String((e as Error)?.message ?? e) },
      );
    } else {
      // No live price and no history — cannot value USDPC. Alert and stop.
      await logAlert(
        sb,
        "ef_fetch_usdpc_price",
        "error",
        `USDPC price fetch failed and no prior price exists`,
        { pair: cfg.pair, error: String((e as Error)?.message ?? e) },
      );
      return new Response(
        JSON.stringify({ ok: false, error: "no price available" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
  }

  const price = usdpcValuation([observed as number, ...hist], VALUATION_WINDOW) ?? (observed as number);

  // The median hides a single odd print by design — but a large gap is worth a look (a real move reaches NAV within days).
  const priorMedian = usdpcValuation(hist, VALUATION_WINDOW - 1);
  if (source === "valr" && priorMedian && Math.abs((observed as number) / priorMedian - 1) > DEVIATION_ALERT) {
    await logAlert(
      sb,
      "ef_fetch_usdpc_price",
      "warn",
      `USDPC observation ${observed} (${basis}) is ${(((observed as number) / priorMedian - 1) * 100).toFixed(1)}% from the ${hist.length}-day median ${priorMedian}; NAV keeps using the median ${price} — check the USDPC/USDT market`,
      { pair: cfg.pair, observed, basis, bid, ask, last: lastTrade, prior_median: priorMedian, valuation: price },
    );
  }

  const { error: upErr } = await sb
    .schema("lth_pvr")
    .from("usdpc_prices_daily")
    .upsert(
      { date: today, price_usd: price, raw_price_usd: observed, bid_usd: bid, ask_usd: ask, last_usd: lastTrade, basis, source, fetched_at: new Date().toISOString() },
      { onConflict: "date" },
    );

  if (upErr) {
    await logAlert(
      sb,
      "ef_fetch_usdpc_price",
      "error",
      `Failed to upsert USDPC price`,
      { date: today, price, source, error: upErr.message },
    );
    return new Response(
      JSON.stringify({ ok: false, error: upErr.message }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }

  return new Response(
    JSON.stringify({ ok: true, date: today, price_usd: price, raw_price_usd: observed, basis, bid, ask, last: lastTrade, source }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
});
