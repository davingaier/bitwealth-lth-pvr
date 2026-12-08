import { assertEquals } from "jsr:@std/assert@1";
import { LiveCustomer, LiveSignal, planCustomerDecision } from "./sth_cb_live.ts";

const sig = (o: Partial<LiveSignal> = {}): LiveSignal => ({ inMarket: true, targetAlloc: 1, prevTargetAlloc: 1, rule: "Hold", note: "", priceUsd: 60_000, ...o });
const cust = (o: Partial<LiveCustomer> = {}): LiveCustomer => ({ customerId: 1, btcBalance: 0, usdtBalance: 0, usdpcValueUsd: 0, lastBuyPx: null, joinPolicy: "immediate", minOrderUsdt: 10, ...o });

Deno.test("join (Policy A): new client with cash while strategy is in market buys everything", () => {
  const d = planCustomerDecision(sig(), cust({ usdtBalance: 5_000, usdpcValueUsd: 5_000 }));
  assertEquals(d.action, "BUY"); assertEquals(d.amountPct, 1); assertEquals(d.rule, "Join: adopt current state");
});

Deno.test("join_policy next_signal: waits while strategy is in market without a new entry", () => {
  const d = planCustomerDecision(sig(), cust({ usdtBalance: 5_000, joinPolicy: "next_signal" }));
  assertEquals(d.action, "HOLD"); assertEquals(d.rule, "Join: waiting for next entry signal");
});

Deno.test("join_policy next_signal: buys on an allocation increase (entry / re-buy)", () => {
  const d = planCustomerDecision(sig({ prevTargetAlloc: 0, rule: "R1 Capitulation buy", note: "cap" }), cust({ usdtBalance: 5_000, joinPolicy: "next_signal" }));
  assertEquals(d.action, "BUY"); assertEquals(d.amountPct, 1); assertEquals(d.rule, "R1 Capitulation buy");
});

Deno.test("join_policy next_signal: once invested, follows the strategy like everyone else", () => {
  const d = planCustomerDecision(sig(), cust({ btcBalance: 0.1, usdtBalance: 1_000, lastBuyPx: 50_000, joinPolicy: "next_signal" }));
  assertEquals(d.action, "BUY"); assertEquals(d.rule, "Deploy contribution");
});

Deno.test("in cash: strategy out of market → HOLD", () => {
  const d = planCustomerDecision(sig({ inMarket: false, targetAlloc: 0 }), cust({ usdtBalance: 5_000 }));
  assertEquals(d.action, "HOLD");
});

Deno.test("monthly contribution while fully invested is deployed", () => {
  const d = planCustomerDecision(sig(), cust({ btcBalance: 0.5, usdtBalance: 200, lastBuyPx: 40_000 }));
  assertEquals(d.action, "BUY"); assertEquals(d.amountPct, 1); assertEquals(d.rule, "Deploy contribution");
});

Deno.test("dust: idle cash below minimum order is left alone", () => {
  const d = planCustomerDecision(sig(), cust({ btcBalance: 0.5, usdtBalance: 5, lastBuyPx: 40_000 }));
  assertEquals(d.action, "HOLD");
});

Deno.test("full exit sells 100% of BTC and is never gated by the no-loss rule", () => {
  const d = planCustomerDecision(sig({ inMarket: false, targetAlloc: 0, prevTargetAlloc: 1, rule: "R3 Trend exit", note: "x" }), cust({ btcBalance: 0.5, lastBuyPx: 90_000 }));
  assertEquals(d.action, "SELL"); assertEquals(d.amountPct, 1); assertEquals(d.rule, "R3 Trend exit");
});

Deno.test("ladder slice to 50% sells half of a fully-invested customer", () => {
  const d = planCustomerDecision(sig({ targetAlloc: 0.5, prevTargetAlloc: 1, rule: "R15 LTH scale-out tier 1 → 50% BTC", note: "s" }), cust({ btcBalance: 1, lastBuyPx: 40_000 }));
  assertEquals(d.action, "SELL"); assertEquals(d.amountPct, 0.5);
});

Deno.test("ladder slice: customer already at the target does nothing", () => {
  // 0.5 BTC @ 60k = 30k, cash 30k → already 50 %
  const d = planCustomerDecision(sig({ targetAlloc: 0.5, prevTargetAlloc: 0.5 }), cust({ btcBalance: 0.5, usdtBalance: 30_000, lastBuyPx: 40_000 }));
  assertEquals(d.action, "HOLD");
});

Deno.test("ladder slice to 20% from a customer at 50% sells 60% of their BTC", () => {
  const d = planCustomerDecision(sig({ targetAlloc: 0.2, prevTargetAlloc: 0.5, rule: "R15 tier 2", note: "" }), cust({ btcBalance: 0.5, usdtBalance: 30_000, lastBuyPx: 40_000 }));
  assertEquals(d.action, "SELL"); assertEquals(d.amountPct, 0.6);
});

Deno.test("per-customer no-loss rule: slice skipped when price is below this customer's last buy", () => {
  const d = planCustomerDecision(sig({ targetAlloc: 0.5, prevTargetAlloc: 1, rule: "R15 tier 1", note: "" }), cust({ btcBalance: 1, lastBuyPx: 65_000 }));
  assertEquals(d.action, "HOLD"); assertEquals(d.rule, "R15 deferred (below last buy)");
});

Deno.test("dip re-buy from 50% back to 100% spends all cash", () => {
  const d = planCustomerDecision(sig({ targetAlloc: 1, prevTargetAlloc: 0.5, rule: "R16 Dip re-buy → 100% BTC", note: "" }), cust({ btcBalance: 0.5, usdtBalance: 30_000, lastBuyPx: 40_000 }));
  assertEquals(d.action, "BUY"); assertEquals(d.amountPct, 1); assertEquals(d.rule, "R16 Dip re-buy → 100% BTC");
});

Deno.test("partial top-up to a 50% target spends only what is needed", () => {
  // 0.2 BTC @60k = 12k, cash 28k → nav 40k, current 30 %, want 20k BTC → buy 8k of 28k cash
  const d = planCustomerDecision(sig({ targetAlloc: 0.5, prevTargetAlloc: 0.5 }), cust({ btcBalance: 0.2, usdtBalance: 28_000, lastBuyPx: 40_000 }));
  assertEquals(d.action, "BUY"); assertEquals(d.amountPct, +(8_000 / 28_000).toFixed(6));
});

Deno.test("unfunded customer → HOLD", () => {
  const d = planCustomerDecision(sig(), cust());
  assertEquals(d.action, "HOLD");
});

// ── Client notices (2026-12-08) ────────────────────────────────────────────────────────────────────────────────
import { positionChangeNotice } from "./sth_cb_live.ts";
import { sthCbActionCopy } from "./strategyEmail.ts";

Deno.test("notice: the next day's remainder of a staged buy, and residue, are not news; a deposit is", () => {
  const r1 = { action: "BUY", targetAlloc: 1, notifiedAt: "2026-12-08T00:51:28Z" };
  // 49 on 9 Dec: 70 % of the R1 buy still to place → engine re-plans it as "Deploy contribution"
  assertEquals(positionChangeNotice({ action: "BUY", rule: "Deploy contribution", targetAlloc: 1, buyUsd: 78000 }, r1, false), { send: false, reason: "continuation" });
  // 65 on 9 Dec: 12.68 USDT left over
  assertEquals(positionChangeNotice({ action: "BUY", rule: "Deploy contribution", targetAlloc: 1, buyUsd: 12.68 }, r1, false), { send: false, reason: "continuation" });
  // same residue with no recent notice at all
  assertEquals(positionChangeNotice({ action: "BUY", rule: "Deploy contribution", targetAlloc: 1, buyUsd: 12.68 }, null, false), { send: false, reason: "residue" });
  // a new deposit being invested is always reported
  assertEquals(positionChangeNotice({ action: "BUY", rule: "Deploy contribution", targetAlloc: 1, buyUsd: 500 }, r1, true), { send: true });
  assertEquals(positionChangeNotice({ action: "BUY", rule: "Deploy contribution", targetAlloc: 1, buyUsd: 5000 }, null, false), { send: true });
  // genuine signals are never suppressed here
  assertEquals(positionChangeNotice({ action: "BUY", rule: "R1 Capitulation buy", targetAlloc: 1, buyUsd: 10 }, r1, false), { send: true });
  assertEquals(positionChangeNotice({ action: "SELL", rule: "R3 Trend exit", targetAlloc: 0 }, r1, false), { send: true });
  // the last notice was a SELL, or for a different target → this buy is news
  assertEquals(positionChangeNotice({ action: "BUY", rule: "Deploy contribution", targetAlloc: 1, buyUsd: 900 }, { action: "SELL", targetAlloc: 0.5, notifiedAt: "x" }, false), { send: true });
});

Deno.test("email copy: a staged buy says so instead of 'Moved into Bitcoin'", () => {
  assertEquals(sthCbActionCopy("BUY", 1, 0, 1).headline, "Moved into Bitcoin");
  assertEquals(sthCbActionCopy("BUY", 1, 0, 1, null).headline, "Moved into Bitcoin");
  const staged = sthCbActionCopy("BUY", 1, 0, 1, 0.298);
  assertEquals(staged.headline, "Moving into Bitcoin");
  assertEquals(staged.detail.includes("about 30%"), true);
  assertEquals(sthCbActionCopy("BUY", 1, 0, 1, 0).detail.includes("has started"), true);
  // (almost) fully placed → normal copy
  assertEquals(sthCbActionCopy("BUY", 1, 0, 1, 0.99).headline, "Moved into Bitcoin");
});
