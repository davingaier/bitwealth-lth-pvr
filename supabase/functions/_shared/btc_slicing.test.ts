// Run with: deno test supabase/functions/_shared/btc_slicing.test.ts
import { assert, assertEquals } from "https://deno.land/std@0.208.0/testing/asserts.ts";
import { planSlice, runSlicedOrders } from "./btc_slicing.ts";
import type { Book, SliceJob, SliceLimits } from "./btc_slicing.ts";

// VALR BTC/USDT as it looked on 2026-12-08 07:18Z: a thin top, a ladder of 0.012 BTC lots, then nothing until +27 %.
const ASKS_8_DEC: Array<[number, number]> = [
  [47380, 0.0210137], [47381, 0.00098269], [47392, 0.012], [47572, 0.02817662], [47628, 0.012], [47865, 0.012], [60349, 0.21204196],
];
const BIDS_8_DEC: Array<[number, number]> = [[47305, 0.05], [47290, 0.02], [47100, 0.012]];
const LIM: SliceLimits = {
  side: "BUY", tolerance: 0.003, tick: 1, qtyDecimals: 8, minNotional: 5, maxBasePerOrder: 2, maxQuotePerOrder: 52000,
  maxRounds: 30, maxIdleRounds: 3, replenishMs: 2000, deadline: 1e12,
};
const job = (remaining: number, quoteBudget: number | null, spendAll = false): SliceJob<null> =>
  ({ remaining, quoteBudget, spendAll, executed: 0, quote: 0, orders: 0, uncertainQty: 0, ref: null });

/** Simulated exchange: IOC BUY takes asks at or below the limit; the maker re-posts `refill` at the top before each read. */
function sim(opts: { refills?: number; refill?: [number, number]; unconfirmed?: boolean } = {}) {
  let asks = ASKS_8_DEC.map(([p, q]) => ({ price: p, quantity: q }));
  let refills = opts.refills ?? 0;
  let clock = 0;
  const fills: Array<{ px: number; qty: number; limit: number }> = [];
  const deps = {
    readBook: (): Promise<Book> => {
      const top = opts.refill ?? [47380, 0.0210137];
      if (refills > 0 && !asks.some((a) => a.price === top[0] && a.quantity > 0)) { refills--; asks = [{ price: top[0], quantity: top[1] }, ...asks.filter((a) => a.price !== top[0])]; }
      return Promise.resolve({ Asks: asks.filter((a) => a.quantity > 0).map((a) => ({ price: String(a.price), quantity: String(a.quantity) })), Bids: BIDS_8_DEC.map(([p, q]) => ({ price: String(p), quantity: String(q) })) });
    },
    place: (_j: SliceJob<null>, limitPx: number, qty: number) => {
      let left = qty, value = 0;
      for (const a of asks) {
        if (left <= 1e-12 || a.price > limitPx) break;
        const take = Math.min(left, a.quantity);
        if (take <= 0) continue;
        a.quantity = +(a.quantity - take).toFixed(8); left = +(left - take).toFixed(8); value += take * a.price;
        fills.push({ px: a.price, qty: take, limit: limitPx });
      }
      const executed = +(qty - left).toFixed(8);
      return Promise.resolve({ executed, avgPrice: executed > 0 ? value / executed : null, final: !opts.unconfirmed });
    },
    sleep: (ms: number) => { clock += ms; return Promise.resolve(); },
    now: () => clock,
  };
  return { deps, fills };
}

Deno.test("planSlice: the cap is measured from the mark price — top of book in, ladder and stray quotes out", () => {
  const book: Book = { Asks: ASKS_8_DEC.map(([p, q]) => ({ price: p, quantity: q })), Bids: BIDS_8_DEC.map(([p, q]) => ({ price: p, quantity: q })), mark: 47345 };
  const buy = planSlice(book, "BUY", 0.003, 1)!;
  assertEquals([buy.limitPx, buy.anchorKind], [47487, "mark"]);   // floor(47345 × 1.003)
  assertEquals(+buy.depth.toFixed(8), 0.03399639);                 // 47380 + 47381 + 47392 only
  const sell = planSlice(book, "SELL", 0.003, 1)!;
  assertEquals([sell.limitPx, sell.anchorKind], [47203, "mark"]);  // ceil(47345 × 0.997)
  assertEquals(+sell.depth.toFixed(8), 0.07);                      // 47305 + 47290, not the 47100 bid
  // the maker pulled its ask to +0.5 %: nothing inside the cap, however the book looks
  const pulled = planSlice({ ...book, Asks: [{ price: 47582, quantity: 0.0209 }, { price: 60349, quantity: 0.2 }] }, "BUY", 0.003, 1)!;
  assertEquals(pulled.depth, 0);
  // a mark out of line with the live book (stale / wrong) is ignored: fall back to the best bid
  const off = planSlice({ ...book, mark: 48000 }, "BUY", 0.003, 1)!;
  assertEquals([off.limitPx, off.anchorKind], [47446, "book"]);    // floor(47305 × 1.003)
  assertEquals(planSlice({ Asks: book.Asks, Bids: [] }, "BUY", 0.003, 1), null);
  assertEquals(planSlice({ Asks: [{ price: 47300, quantity: 1 }], Bids: book.Bids }, "BUY", 0.003, 1), null);   // crossed
});

Deno.test("a large buy takes the refilling top of book and never pays for the ladder; the rest stays for the next run", async () => {
  const { deps, fills } = sim({ refills: 4 });
  const j = job(0.86, 100_000);
  const res = await runSlicedOrders([j], deps, LIM);
  assertEquals(res.stop, "idle");                                        // maker stopped refilling
  assert(fills.every((f) => f.px <= f.limit && f.px <= 47446), "a fill above the cap");
  assert(!fills.some((f) => f.px >= 47572), "ladder lot bought");
  // first sweep 0.03399639, then 4 refills of 0.0210137
  assertEquals(j.executed, +(0.03399639 + 4 * 0.0210137).toFixed(8));
  assertEquals(j.remaining, +(0.86 - j.executed).toFixed(8));
  assert(j.quote / j.executed < 47385, `average ${j.quote / j.executed}`);
});

Deno.test("an all-in buy spends the cash, not a BTC quantity fixed at the signal price — and never more than the cash", async () => {
  const { deps } = sim({ refills: 20, refill: [47380, 0.5] });
  const j = job(0.008, 398.01, true);                                    // planned qty would leave ~19 USDT idle
  const res = await runSlicedOrders([j], deps, LIM);
  assertEquals(res.stop, "done");
  assert(j.quote <= 398.01 + 1e-6, `overspent: ${j.quote}`);
  assert(398.01 - j.quote < LIM.minNotional, `left idle: ${398.01 - j.quote}`);
});

Deno.test("several clients share the visible depth pro rata each round", async () => {
  const { deps } = sim({ refills: 3, refill: [47380, 0.11] });
  const big = job(1.0, 1e9), small = job(0.1, 1e9);
  await runSlicedOrders([big, small], deps, LIM);
  assert(big.executed > 0 && small.executed > 0);
  const ratio = big.executed / small.executed;
  assert(ratio > 9 && ratio < 11, `expected ~10:1, got ${ratio}`);
});

Deno.test("an order whose outcome cannot be confirmed stops the job and is counted as traded", async () => {
  const { deps } = sim({ refills: 5, unconfirmed: true });
  const j = job(0.5, null);
  const res = await runSlicedOrders([j], { ...deps }, { ...LIM, side: "BUY" });
  assertEquals(j.orders, 1);
  assertEquals(j.uncertainQty, 0.5);
  assertEquals(j.remaining, 0);
  assertEquals(res.stop, "done");
});
