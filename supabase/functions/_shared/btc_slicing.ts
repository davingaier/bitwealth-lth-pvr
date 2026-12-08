// _shared/btc_slicing.ts
// Executing a LARGE BTC/USDT order on VALR in price-capped immediate-or-cancel slices (2026-12-08).
//
// Why — the R1 buy of 2026-12-08. VALR's BTC/USDT book is one market maker's quote: 0.02–0.7 BTC near the top
// (it shrinks while it is being hit and refills slowly), then a ladder of 0.012 BTC lots at +0.4 %, +0.6 %, +1.1 %,
// then nothing until +27 %. The old path rested a post-only LIMIT at the bid and, after 5 minutes or a 0.25 % move,
// replaced it with ONE MARKET order. That order swept the top AND the ladder until VALR's slippage band cut it off
// after $2–10k, and the remainder waited for the next 10-minute retry: customer 49's last 0.86 BTC took 62 minutes
// and eight sweeps, each paying up to 1.2 % for the ladder lots.
//
// How — each slice is a LIMIT order with timeInForce IOC at a price cap measured from a FAIR price, not from the
// side of the book we are consuming:
//   BUY  : at most `tolerance` above fair          SELL : at most `tolerance` below fair
//   fair = VALR's mark price for the pair (tracks the global BTC price to ~0.03 %), as long as the live book agrees
//          with it; otherwise the best price on OUR side of the book (our own buying moves the asks, not the bid).
// The maker's ask flickers between ~+0.1 % and ~+0.6 % over fair every few seconds; a cap of +0.3 % takes it when it
// is cheap and skips it when it is not, and can never reach the ladder or a stray quote. The order takes whatever is
// offered inside the cap — including liquidity a snapshot did not show — and nothing beyond it. The loop then waits
// for the maker to re-quote and repeats; what is left stays pending for the next run (every minute). With several
// clients the visible depth is shared pro rata each round, rotating who goes first.
//
// The book must be the LIVE (authenticated) one: VALR's public order book is a cache that can be tens of seconds old.

import { allocateProRata, rotated } from "./usdpc_allocation.ts";

export interface BookLevel { price: string | number; quantity: string | number }
export interface Book { Asks: BookLevel[]; Bids: BookLevel[]; /** fair price (VALR mark), when a fresh one is available */ mark?: number | null }
export type Side = "BUY" | "SELL";

export interface SlicePlan {
  /** limit price of the IOC order (already on the tick) */
  limitPx: number;
  /** the price the cap is measured from */
  anchor: number;
  /** "mark" = VALR mark price; "book" = best price on our side of the book (mark missing or out of line with the book) */
  anchorKind: "mark" | "book";
  /** base units on the opposite side at the limit or better */
  depth: number;
}

const floorTo = (v: number, decimals: number): number => {
  const f = Math.pow(10, decimals);
  return Math.floor(v * f) / f;        // strictly down: a BUY sized up by rounding would exceed the cash on the account
};

// The mark is trusted only while the book straddles it plausibly: our side within 1 % below / 0.4 % above it.
const MARK_OUR_SIDE_MAX_BEYOND = 0.004;
const MARK_OUR_SIDE_MAX_BEHIND = 0.01;

/**
 * Price cap and the depth inside it. Returns null when there is no usable two-sided quote (no price on our side,
 * nothing on the other side, or a crossed book) — do not trade on it.
 */
export function planSlice(book: Book, side: Side, tolerance: number, tick: number): SlicePlan | null {
  const bestBid = Number(book?.Bids?.[0]?.price ?? 0);
  const bestAsk = Number(book?.Asks?.[0]?.price ?? 0);
  if (!(bestBid > 0) || !(bestAsk > 0) || bestBid >= bestAsk) return null;
  const mark = Number(book?.mark ?? 0);
  if (side === "BUY") {
    const markOk = mark > 0 && bestBid <= mark * (1 + MARK_OUR_SIDE_MAX_BEYOND) && bestBid >= mark * (1 - MARK_OUR_SIDE_MAX_BEHIND);
    const anchor = markOk ? mark : bestBid;
    const limitPx = Math.floor((anchor * (1 + tolerance)) / tick + 1e-9) * tick;
    let depth = 0;
    for (const a of book.Asks) if (Number(a.price) <= limitPx) depth += Number(a.quantity);
    return { limitPx, anchor, anchorKind: markOk ? "mark" : "book", depth };
  }
  const markOk = mark > 0 && bestAsk >= mark * (1 - MARK_OUR_SIDE_MAX_BEYOND) && bestAsk <= mark * (1 + MARK_OUR_SIDE_MAX_BEHIND);
  const anchor = markOk ? mark : bestAsk;
  const limitPx = Math.ceil((anchor * (1 - tolerance)) / tick - 1e-9) * tick;
  let depth = 0;
  for (const b of book.Bids) if (Number(b.price) >= limitPx) depth += Number(b.quantity);
  return { limitPx, anchor, anchorKind: markOk ? "mark" : "book", depth };
}

export interface SliceJob<R> {
  /** base units (BTC) still to trade in this run */
  remaining: number;
  /** BUY only: quote (USDT) that may still be committed; null = not budget-bound (SELL) */
  quoteBudget: number | null;
  /** BUY only: ignore `remaining` and spend the whole quote budget (an all-in buy) */
  spendAll: boolean;
  executed: number;
  quote: number;
  orders: number;
  /** base units of orders whose outcome could not be confirmed — counted as traded so we never trade twice */
  uncertainQty: number;
  ref: R;
}

export interface SliceDeps<R> {
  readBook: () => Promise<Book>;
  /**
   * Place ONE IOC limit order and wait until it is final. `final: false` = the exchange did not confirm the outcome
   * in time. Throwing = rejected at placement; the whole run stops (the next run retries).
   */
  place: (
    job: SliceJob<R>, limitPx: number, qty: number,
    ctx: { round: number; anchor: number; anchorKind: "mark" | "book"; depth: number },
  ) => Promise<{ executed: number; avgPrice: number | null; final: boolean }>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

export interface SliceLimits {
  side: Side;
  /** max distance of the limit from the best price on our side, e.g. 0.0045 */
  tolerance: number;
  tick: number;
  qtyDecimals: number;
  /** smallest order worth placing, in quote units */
  minNotional: number;
  maxBasePerOrder: number;
  maxQuotePerOrder: number;
  maxRounds: number;
  /** consecutive rounds with nothing inside the cap (or nothing filled) before giving up for this run */
  maxIdleRounds: number;
  /** pause between rounds so the maker can refill */
  replenishMs: number;
  /** absolute time (ms) after which no new round starts */
  deadline: number;
}

export interface SliceRunResult {
  rounds: number;
  stop: "done" | "idle" | "deadline" | "rounds" | "book" | "error";
  lastPlan: SlicePlan | null;
  error?: string;
}

/**
 * Trade every job down inside the price cap. Mutates the jobs. Never commits more than a job's `remaining` (unless
 * `spendAll`) or its `quoteBudget`.
 */
export async function runSlicedOrders<R>(jobs: SliceJob<R>[], deps: SliceDeps<R>, lim: SliceLimits): Promise<SliceRunResult> {
  const res: SliceRunResult = { rounds: 0, stop: "done", lastPlan: null };
  let idle = 0;
  for (;;) {
    if (deps.now() >= lim.deadline) { res.stop = "deadline"; return res; }
    if (res.rounds >= lim.maxRounds) { res.stop = "rounds"; return res; }
    let book: Book;
    try { book = await deps.readBook(); } catch (e) { res.stop = "book"; res.error = e instanceof Error ? e.message : String(e); return res; }
    const plan = planSlice(book, lim.side, lim.tolerance, lim.tick);
    res.lastPlan = plan;
    if (!plan) {
      if (++idle >= lim.maxIdleRounds) { res.stop = "idle"; return res; }
      await deps.sleep(lim.replenishMs);
      continue;
    }
    const px = plan.limitPx;
    const minBase = lim.minNotional / px;
    const needOf = (j: SliceJob<R>): number => {
      if (j.uncertainQty > 0) return 0;                                   // outcome unknown — stop trading this job
      const byBudget = j.quoteBudget == null ? Number.POSITIVE_INFINITY : Math.max(0, j.quoteBudget) / px;
      return j.spendAll && j.quoteBudget != null ? byBudget : Math.min(Math.max(0, j.remaining), byBudget);
    };
    const live = jobs.map((j, idx) => ({ idx, need: needOf(j) })).filter((n) => n.need >= minBase);
    if (!live.length) { res.stop = "done"; return res; }
    if (plan.depth < minBase) {
      if (++idle >= lim.maxIdleRounds) { res.stop = "idle"; return res; }
      await deps.sleep(lim.replenishMs);
      continue;
    }
    res.rounds++;
    // one client: offer the whole need (IOC takes only what is inside the cap); several: share the visible depth
    const totalNeed = live.reduce((s, n) => s + n.need, 0);
    const alloc = live.length === 1
      ? new Map<number, number>([[live[0].idx, live[0].need]])
      : allocateProRata(live.map((n) => ({ key: n.idx, need: n.need })), Math.min(plan.depth, totalNeed), lim.qtyDecimals, minBase);
    let executedRound = 0;
    for (const idx of rotated(live.map((n) => n.idx), res.rounds - 1)) {
      const job = jobs[idx];
      const qty = floorTo(Math.min(alloc.get(idx) ?? 0, lim.maxBasePerOrder, lim.maxQuotePerOrder / px), lim.qtyDecimals);
      if (qty < minBase) continue;
      let r: { executed: number; avgPrice: number | null; final: boolean };
      try {
        r = await deps.place(job, px, qty, { round: res.rounds, anchor: plan.anchor, anchorKind: plan.anchorKind, depth: plan.depth });
      } catch (e) {
        res.stop = "error"; res.error = e instanceof Error ? e.message : String(e);
        return res;
      }
      job.orders++;
      if (!r.final) {
        job.uncertainQty = +(job.uncertainQty + qty).toFixed(8);
        job.remaining = +(job.remaining - qty).toFixed(8);
        if (job.quoteBudget != null) job.quoteBudget -= qty * px;
        continue;
      }
      const executed = Math.max(0, Math.min(Number(r.executed) || 0, qty));
      const paid = executed * (Number(r.avgPrice) > 0 ? Number(r.avgPrice) : px);
      job.executed = +(job.executed + executed).toFixed(8);
      job.quote += paid;
      job.remaining = +(job.remaining - executed).toFixed(8);
      if (job.quoteBudget != null) job.quoteBudget -= paid;
      executedRound += executed;
    }
    if (executedRound > 0) idle = 0;
    else if (++idle >= lim.maxIdleRounds) { res.stop = "idle"; return res; }
    await deps.sleep(lim.replenishMs);
  }
}
