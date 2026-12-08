// Run with: deno test supabase/functions/_shared/usdpc_allocation.test.ts
import { assert, assertEquals } from "https://deno.land/std@0.208.0/testing/asserts.ts";
import { allocateProRata, bidDepthAtOrAbove, medianOf, rotated, runProRataSell, usdpcReferencePrice } from "./usdpc_allocation.ts";
import type { ConvCustomerState, ProRataLimits } from "./usdpc_allocation.ts";

// ── Simulated VALR USDPC/USDT bid ladder ─────────────────────────────────────────────────────────────────────────
// The 8 Dec 2026 book as reconstructed from the fills: 41,360.10 USDPC of maker bids from 1.2086 down to 1.1855,
// then nothing until a stray 1.08831.
const LADDER_8_DEC: Array<[number, number]> = [
  [1.2086, 9908.42], [1.198, 3560.39], [1.195, 10000], [1.193, 1000], [1.192, 1000], [1.19, 10000], [1.1875, 5000], [1.1855, 891.29], [1.08831, 50],
];
const LIM: ProRataLimits = { minChunk: 1, maxPerOrder: 46000, maxRounds: 12, roundSlices: 3, minSlice: 1000, budgetMs: 70000, replenishMs: 800 };

function simBook(ladder: Array<[number, number]>, floor: number, opts: { refills?: number; pullAfterOrders?: number; rejectAfterOrders?: number; staleReads?: boolean; ioc?: boolean } = {}) {
  let bids = ladder.map(([p, q]) => ({ price: p, quantity: q }));
  let refills = opts.refills ?? 0;
  let clock = 0;
  let lastRead: number | null = null;
  const orders: Array<{ customerId: number; coid: string; chunk: number; executed: number; avg: number; minPx: number }> = [];
  const deps = {
    readDepth: () => {
      if (bidDepthAtOrAbove(bids, floor) < 1 && refills > 0) { refills--; bids = ladder.map(([p, q]) => ({ price: p, quantity: q })); }
      const now = bidDepthAtOrAbove(bids, floor);
      // staleReads: the public order book lags one read behind (what happened at 04:20Z on 2026-12-08)
      const depth = opts.staleReads && lastRead !== null ? lastRead : now;
      lastRead = now;
      return Promise.resolve({ depth, bestBid: bids.find((b) => b.quantity > 0)?.price ?? 0 });
    },
    // ioc = LIMIT at the floor, immediate-or-cancel (only bids ≥ floor); otherwise a MARKET sell that eats the book
    // from the top whatever the price
    sell: (c: ConvCustomerState<null>, _ci: unknown, chunk: number, coid: string) => {
      if (opts.rejectAfterOrders !== undefined && orders.length >= opts.rejectAfterOrders) return Promise.reject(new Error("slippage price band"));
      if (opts.pullAfterOrders !== undefined && orders.length >= opts.pullAfterOrders) bids = [];
      let left = chunk, value = 0, minPx = Infinity;
      for (const b of bids) {
        if (left <= 1e-9) break;
        if (opts.ioc && b.price < floor) break;
        const take = Math.min(left, b.quantity);
        if (take <= 0) continue;
        b.quantity = +(b.quantity - take).toFixed(8); left = +(left - take).toFixed(8); value += take * b.price; minPx = Math.min(minPx, b.price);
      }
      const executed = +(chunk - left).toFixed(8);
      orders.push({ customerId: c.customerId, coid, chunk, executed, avg: executed > 0 ? value / executed : 0, minPx });
      return Promise.resolve({ executed, avgPrice: executed > 0 ? value / executed : null });
    },
    sleep: (ms: number) => { clock += ms; return Promise.resolve(); },
    now: () => clock,
  };
  return { deps, orders, advance: (ms: number) => { clock += ms; } };
}
const cust = (id: number, ...needs: number[]): ConvCustomerState<null> => ({
  customerId: id, acct: null, intents: needs.map((n, k) => ({ intentId: `i${id}-${k}`, remaining: n, chunkNo: 0, sold: 0, raised: 0, placed: 0 })),
});
const soldOf = (c: ConvCustomerState<null>) => c.intents.reduce((s, x) => s + x.sold, 0);
const avgOf = (c: ConvCustomerState<null>) => c.intents.reduce((s, x) => s + x.raised, 0) / soldOf(c);

Deno.test("8 Dec replay: anchored floor + pro rata — equal fill %, similar prices, nothing sold below the floor", async () => {
  const floor = 1.20423 * 0.99;                                     // 7-day median × (1 − 1 %) = 1.19219
  const c999 = cust(999, 12541.30), c65 = cust(65, 927.51), c49 = cust(49, 46000, 46000, 1300.35);
  const { deps, orders } = simBook(LADDER_8_DEC, floor);
  const res = await runProRataSell([c999, c65, c49], deps, LIM);

  const eligible = 9908.42 + 3560.39 + 10000 + 1000;                // bids ≥ 1.19219 (the old rule sold all 41,360 down to 1.1855)
  const total = soldOf(c999) + soldOf(c65) + soldOf(c49);
  assert(total <= eligible + 1e-6 && total > eligible - 3, `sold ${total} of ${eligible} eligible`);
  assert(Math.min(...orders.map((o) => o.minPx)) >= floor, "no fill below the anchored floor");
  // fill fraction: 100 % / 100 % / 30 % under the old sequential rule
  const fr = [soldOf(c999) / 12541.30, soldOf(c65) / 927.51, soldOf(c49) / 93300.35];
  assert(Math.max(...fr) - Math.min(...fr) < 0.005, `fill fractions ${fr.map((f) => (f * 100).toFixed(2)).join(" / ")} %`);
  // price: 1.2040 / 1.1963 / 1.1915 under the old rule (1.05 % apart)
  const px = [avgOf(c999), avgOf(c65), avgOf(c49)];
  assert(Math.max(...px) / Math.min(...px) - 1 < 0.005, `avg prices ${px.map((p) => p.toFixed(4)).join(" / ")}`);
  assert(res.rounds >= 3, "depth was offered in slices");
  // every intent accounts for exactly what was sold from it
  for (const c of [c999, c65, c49]) for (const i of c.intents) assert(i.remaining >= 0 && i.sold >= 0);
  assertEquals(+(c49.intents[0].remaining + c49.intents[0].sold).toFixed(2), 46000);
});

Deno.test("single customer (49 today): consumes the eligible depth in intent order, one customerOrderId per order", async () => {
  const floor = 1.20423 * 0.99;
  const c49 = cust(49, 18108.71, 46000, 1300.35);
  c49.intents[0].chunkNo = 2;                                        // two orders already placed for this intent this morning
  const { deps, orders } = simBook(LADDER_8_DEC, floor);
  await runProRataSell([c49], deps, LIM);
  assertEquals(orders.map((o) => o.coid), ["i49-0-c3", "i49-1"]);
  assertEquals(c49.intents[0].remaining, 0);
  assertEquals(+c49.intents[1].sold.toFixed(2), +(24468.81 - 18108.71).toFixed(2));
  assertEquals(c49.intents[2].sold, 0);
});

Deno.test("deep book: everyone is filled, nobody sells more than they hold, 46k per-order cap respected", async () => {
  const c999 = cust(999, 12541.30), c65 = cust(65, 927.51), c49 = cust(49, 46000, 46000, 1300.35);
  const { deps, orders } = simBook([[1.2086, 500000]], 1.19);
  await runProRataSell([c999, c65, c49], deps, LIM);
  for (const [c, need] of [[c999, 12541.30], [c65, 927.51], [c49, 93300.35]] as const) {
    assert(soldOf(c) <= need + 1e-9, `customer ${c.customerId} oversold`);
    assert(need - soldOf(c) < 1, `customer ${c.customerId} left ${need - soldOf(c)}`);
  }
  assert(orders.every((o) => o.chunk <= 46000));
  // a single 100k intent needs three orders
  const big = cust(1, 100000);
  const b = simBook([[1.2086, 500000]], 1.19);
  await runProRataSell([big], b.deps, LIM);
  assertEquals(b.orders.map((o) => o.chunk), [46000, 46000, 8000]);
});

Deno.test("the maker replenishing is picked up; the round and time limits stop the phase", async () => {
  const floor = 1.20423 * 0.99;
  const c49 = cust(49, 46000, 46000, 1300.35);
  const s = simBook(LADDER_8_DEC, floor, { refills: 5 });
  await runProRataSell([c49], s.deps, LIM);
  assert(93300.35 - soldOf(c49) < 1, "four ladder loads complete the conversion");
  // time budget: no new round once the budget is spent
  const slow = simBook(LADDER_8_DEC, floor, { refills: 5 });
  const c = cust(49, 46000, 46000, 1300.35);
  const origSell = slow.deps.sell;
  slow.deps.sell = (...a: Parameters<typeof origSell>) => { slow.advance(80000); return origSell(...a); };
  const r = await runProRataSell([c], slow.deps, LIM);
  assertEquals(r.rounds, 1);
});

Deno.test("book pulled mid-phase or order rejected: stop cleanly, state stays consistent", async () => {
  const floor = 1.20423 * 0.99;
  // the maker pulls every bid after the first order: the second order executes nothing → phase stops
  const a = [cust(999, 12541.30), cust(65, 927.51), cust(49, 93300.35)];
  const pulled = simBook(LADDER_8_DEC, floor, { pullAfterOrders: 1 });
  const r1 = await runProRataSell(a, pulled.deps, LIM);
  assertEquals(r1.bookGone, true);
  assertEquals(pulled.orders.length, 2);
  assertEquals(soldOf(a[0]) + soldOf(a[1]) + soldOf(a[2]), pulled.orders[0].executed);
  // VALR rejects at placement: the order number is handed back so the next run reuses it
  const b = [cust(999, 12541.30), cust(49, 93300.35)];
  const rej = simBook(LADDER_8_DEC, floor, { rejectAfterOrders: 1 });
  const r2 = await runProRataSell(b, rej.deps, LIM);
  assertEquals(r2.bookGone, true);
  assertEquals(b[0].intents[0].chunkNo + b[1].intents[0].chunkNo, 1);
  // no bids at all (this morning): nothing placed, nothing changed
  const none = simBook([[1.08831, 50]], floor);
  const c = [cust(49, 18108.71, 46000, 1300.35)];
  const r3 = await runProRataSell(c, none.deps, LIM);
  assertEquals([r3.rounds, none.orders.length, soldOf(c[0])], [0, 0, 0]);
});

// 2026-12-08: what each client needed vs the bids available
const NEEDS = [{ key: 999, need: 12541.30 }, { key: 65, need: 927.51 }, { key: 49, need: 93300.35 }];
const sum = (m: Map<number, number>) => [...m.values()].reduce((s, v) => s + v, 0);

Deno.test("pro rata: scarce depth is shared in proportion to need (8 Dec: everyone ≈ 38.7 %, not 100/100/30)", () => {
  const a = allocateProRata(NEEDS, 41360.10);
  assert(sum(a) <= 41360.10);
  assert(sum(a) > 41360.10 - 0.03, "only rounding dust is left unallocated");
  for (const n of NEEDS) {
    const frac = a.get(n.key)! / n.need;
    assert(Math.abs(frac - 41360.10 / 106769.16) < 0.0001, `customer ${n.key} got ${(frac * 100).toFixed(2)} %`);
  }
});

Deno.test("pro rata: when the depth covers everyone each client gets the full need, never more", () => {
  const a = allocateProRata(NEEDS, 500000);
  assertEquals(a.get(999), 12541.3);
  assertEquals(a.get(65), 927.51);
  assertEquals(a.get(49), 93300.35);
});

Deno.test("pro rata: a share below the exchange minimum is dropped for the round and nothing is over-allocated", () => {
  const a = allocateProRata([{ key: 1, need: 100000 }, { key: 2, need: 5 }], 10000);
  assertEquals(a.get(2), 0);          // 0.49 USDPC < 1 minimum
  assert(a.get(1)! <= 10000);
  // once the big client is done the small one is served in full
  assertEquals(allocateProRata([{ key: 1, need: 0 }, { key: 2, need: 5 }], 10000).get(2), 5);
  // no depth → nothing
  assertEquals(sum(allocateProRata(NEEDS, 0.5)), 0);
});

Deno.test("reference price: median of prior days ignores a single distorted print and the live mark", () => {
  // 1–7 Dec stored prices; the live mark on 8 Dec was our own last sale (1.1855)
  const prior = [1.20423, 1.20423, 1.20423, 1.21121, 1.19875, 1.19875, 1.19875];
  const r = usdpcReferencePrice(prior, 1.1855);
  assertEquals(r.source, "median");
  assertEquals(r.price, 1.20423);
  // next day the contaminated 1.1855 print is in the window: the median is still a genuine earlier print, not 1.1855
  assertEquals(usdpcReferencePrice([...prior.slice(1), 1.1855], 1.1855).price, 1.19875);
  // too little history → live mark; nothing at all → 0 (caller must not trade)
  assertEquals(usdpcReferencePrice([1.2], 1.21), { price: 1.21, source: "mark", samples: 1 });
  assertEquals(usdpcReferencePrice([], 0).price, 0);
  assertEquals(medianOf([3, 1, 2, 4]), 2.5);
});

Deno.test("depth above the floor and rotation", () => {
  const bids = [{ price: "1.2086", quantity: "9908.42" }, { price: "1.198", quantity: "3560.39" }, { price: "1.19", quantity: "10000" }, { price: "1.08831", quantity: "50" }];
  assertEquals(bidDepthAtOrAbove(bids, 1.1922), 9908.42 + 3560.39);
  assertEquals(bidDepthAtOrAbove(bids, 1.25), 0);
  assertEquals(rotated([999, 65, 49], 0), [999, 65, 49]);
  assertEquals(rotated([999, 65, 49], 1), [65, 49, 999]);
  assertEquals(rotated([999, 65, 49], 5), [49, 999, 65]);
});

Deno.test("stale order-book snapshot (04:20Z 8 Dec): a MARKET chunk overshoots the floor, a LIMIT-IOC chunk cannot", async () => {
  const floor = 1.20423 * 0.99;
  // the maker's ladder as it was at 04:20: 16,000 at ~1.20, then rungs below the floor
  const ladder: Array<[number, number]> = [[1.2, 16000], [1.19, 15000], [1.1875, 10000], [1.08831, 50]];
  // what the first version did: market orders sized from a snapshot that still showed the 16,000 just taken
  const mkt = simBook(ladder, floor, { staleReads: true });
  const a = cust(49, 18108.71, 46000, 1300.35);
  await runProRataSell([a], mkt.deps, LIM);
  assert(Math.min(...mkt.orders.filter((o) => o.executed > 0).map((o) => o.minPx)) < floor, "reproduces the overshoot");
  assert(soldOf(a) > 16000);
  // the fix: the same stale snapshot, but the order itself carries the floor
  const ioc = simBook(ladder, floor, { staleReads: true, ioc: true });
  const b = cust(49, 18108.71, 46000, 1300.35);
  const r = await runProRataSell([b], ioc.deps, LIM);
  assertEquals(soldOf(b), 16000);
  assert(Math.min(...ioc.orders.filter((o) => o.executed > 0).map((o) => o.minPx)) >= floor);
  assertEquals(r.bookGone, true);                                   // second-round order executed nothing → phase stops
  // and with three clients on a stale book nobody is filled below the floor either
  const three = [cust(999, 12541.30), cust(65, 927.51), cust(49, 93300.35)];
  const s3 = simBook(LADDER_8_DEC, floor, { staleReads: true, ioc: true });
  await runProRataSell(three, s3.deps, LIM);
  assert(s3.orders.filter((o) => o.executed > 0).every((o) => o.minPx >= floor));
  assert(soldOf(three[0]) + soldOf(three[1]) + soldOf(three[2]) <= 9908.42 + 3560.39 + 10000 + 1000 + 1e-6);
});
