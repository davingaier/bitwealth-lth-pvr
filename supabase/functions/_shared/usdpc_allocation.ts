// _shared/usdpc_allocation.ts
// Pure helpers for selling USDPC into VALR's thin USDPC/USDT book fairly (2026-12-08).
//
// Background — R1 capitulation buy of 2026-12-08: three clients needed 106,769 USDPC converted; the book held 41,360
// of acceptable bids. The executor processed clients one after another, so the first (999) took the best bids and
// finished, the last and largest (49) got the worst prices and only 30 % of his order. And the "max 1 % below mark"
// guard followed VALR's mark price, which is just the last trade — our own sells walked it from 1.2123 to 1.1855, so
// later chunks went through ~2 % below where the run started.
//
//   allocateProRata      — split the bid depth on offer across clients in proportion to what each still needs.
//   usdpcReferencePrice  — reference for the slippage floor that our own trades cannot move during a run: the median
//                          of the stored daily prices from BEFORE the trade date (a single print is ±1.5 % noise).

export interface DepthNeed {
  /** customer id */
  key: number;
  /** base units (USDPC) the customer still needs to sell */
  need: number;
}

const floorTo = (v: number, decimals: number): number => {
  const f = Math.pow(10, decimals);
  return Math.floor(v * f) / f;
};

/**
 * Pro-rata allocation of `offer` base units. Every allocation is ≤ the customer's need, floored to `decimals`
 * (so the sum never exceeds `offer`), and an allocation below `minChunk` is dropped to 0 for this round (the exchange
 * would reject it; the customer is served in a later round, at the latest when the others are done).
 * When the offer covers everyone, each customer gets the full need.
 */
export function allocateProRata(needs: DepthNeed[], offer: number, decimals = 2, minChunk = 1): Map<number, number> {
  const out = new Map<number, number>();
  for (const n of needs) out.set(n.key, 0);
  const live = needs.filter((n) => Number.isFinite(n.need) && n.need >= minChunk);
  const total = live.reduce((s, n) => s + n.need, 0);
  if (!(offer >= minChunk) || !(total > 0)) return out;
  if (total <= offer) {
    for (const n of live) out.set(n.key, floorTo(n.need, decimals));
    return out;
  }
  for (const n of live) {
    const share = floorTo((n.need / total) * offer, decimals);
    out.set(n.key, share >= minChunk ? share : 0);
  }
  return out;
}

export function medianOf(values: number[]): number | null {
  const v = values.filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

export interface UsdpcReference {
  price: number;
  source: "median" | "mark";
  samples: number;
}

/**
 * Reference price for the sell floor. `priorDailyPrices` are the stored daily USDPC prices for dates strictly before
 * the trade date (so nothing traded in this run can be in them). With fewer than `minSamples` usable prices the live
 * mark is used instead (bootstrap / missing history). Returns price 0 when neither is available — do not trade.
 */
export function usdpcReferencePrice(priorDailyPrices: number[], liveMark: number, minSamples = 3): UsdpcReference {
  const usable = priorDailyPrices.filter((x) => Number.isFinite(x) && x > 0);
  const med = usable.length >= minSamples ? medianOf(usable) : null;
  if (med && med > 0) return { price: med, source: "median", samples: usable.length };
  return { price: Number.isFinite(liveMark) && liveMark > 0 ? liveMark : 0, source: "mark", samples: usable.length };
}

/** Base units bid at or above `floor`. */
export function bidDepthAtOrAbove(bids: Array<{ price: string | number; quantity: string | number }>, floor: number): number {
  let depth = 0;
  for (const b of bids ?? []) if (Number(b.price) >= floor) depth += Number(b.quantity);
  return depth;
}

/** Rotate the service order each round so no customer is always first at the top of the book. */
export function rotated<T>(items: T[], by: number): T[] {
  if (!items.length) return [];
  const k = ((by % items.length) + items.length) % items.length;
  return items.slice(k).concat(items.slice(0, k));
}

// ---------------------------------------------------------------------------
// The selling loop (exchange access injected so it can be driven by a simulated book in tests)
// ---------------------------------------------------------------------------
export interface ConvIntentState {
  intentId: string;
  /** base units still to sell for this intent */
  remaining: number;
  /** exchange orders already placed for this intent (previous runs included) — numbers the customerOrderId */
  chunkNo: number;
  sold: number;
  raised: number;
  placed: number;
}
export interface ConvCustomerState<A> {
  customerId: number;
  acct: A;
  intents: ConvIntentState[];
}
export interface ProRataDeps<A> {
  /** bids at or above the floor, in base units */
  readDepth: () => Promise<{ depth: number; bestBid: number }>;
  /**
   * Place ONE market sell of `chunk` base units and wait until it is final. Returns what executed.
   * Throwing means "rejected at placement" (the book moved): the phase stops and the retry continues later.
   */
  sell: (
    c: ConvCustomerState<A>, intent: ConvIntentState, chunk: number, customerOrderId: string,
    ctx: { round: number; depth: number; alloc: number },
  ) => Promise<{ executed: number; avgPrice: number | null }>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}
export interface ProRataLimits {
  minChunk: number;
  maxPerOrder: number;
  maxRounds: number;
  /** with several customers, offer 1/roundSlices of the first visible depth per round (interleaving = price fairness) */
  roundSlices: number;
  minSlice: number;
  /** stop starting new rounds after this many ms */
  budgetMs: number;
  /** pause between rounds so the maker can replenish */
  replenishMs: number;
}
export interface ProRataResult {
  rounds: number;
  lastDepth: number;
  lastBestBid: number;
  /** true when the book was pulled / an order was rejected mid-phase */
  bookGone: boolean;
}

/**
 * Sell every customer's remaining USDPC into the bids above the floor, sharing the depth pro rata each round.
 * Mutates the intent states (remaining / sold / raised / placed / chunkNo). Never sells more than `remaining`.
 */
export async function runProRataSell<A>(custs: ConvCustomerState<A>[], deps: ProRataDeps<A>, lim: ProRataLimits): Promise<ProRataResult> {
  const remainingOf = (c: ConvCustomerState<A>) => c.intents.reduce((s, x) => s + x.remaining, 0);
  const res: ProRataResult = { rounds: 0, lastDepth: 0, lastBestBid: 0, bookGone: false };
  let sliceSize = 0;
  const start = deps.now();
  while (!res.bookGone && res.rounds < lim.maxRounds && deps.now() - start < lim.budgetMs) {
    const needs = custs.map((c) => ({ key: c.customerId, need: remainingOf(c) })).filter((n) => n.need >= lim.minChunk);
    if (!needs.length) break;
    if (res.rounds > 0) await deps.sleep(lim.replenishMs);
    const d = await deps.readDepth();
    res.lastDepth = d.depth; res.lastBestBid = d.bestBid;
    if (d.depth < lim.minChunk) break;                                  // no acceptable bids right now
    const totalNeed = needs.reduce((s, n) => s + n.need, 0);
    if (!sliceSize) sliceSize = needs.length > 1 ? Math.max(d.depth / lim.roundSlices, lim.minSlice) : Number.POSITIVE_INFINITY;
    const alloc = allocateProRata(needs, Math.min(d.depth, totalNeed, sliceSize), 2, lim.minChunk);
    let soldThisRound = 0;
    for (const cid of rotated(needs.map((n) => n.key), res.rounds)) {
      if (res.bookGone) break;
      const c = custs.find((x) => x.customerId === cid)!;
      let x = alloc.get(cid) ?? 0;
      for (const ci of c.intents) {
        if (res.bookGone || x < lim.minChunk) break;
        const chunk = Math.floor(Math.min(x, ci.remaining, lim.maxPerOrder) * 100) / 100;
        if (chunk < lim.minChunk) continue;
        ci.chunkNo++;
        const coid = ci.chunkNo === 1 ? ci.intentId : `${ci.intentId}-c${ci.chunkNo}`;
        let fin: { executed: number; avgPrice: number | null };
        try {
          fin = await deps.sell(c, ci, chunk, coid, { round: res.rounds + 1, depth: d.depth, alloc: alloc.get(cid) ?? 0 });
        } catch (_placeErr) {
          ci.chunkNo--;
          res.bookGone = true;
          break;
        }
        const executed = Math.max(0, Math.min(Number(fin.executed) || 0, chunk));
        ci.placed++;
        ci.sold += executed;
        ci.raised += executed * (Number(fin.avgPrice) > 0 ? Number(fin.avgPrice) : d.bestBid);
        ci.remaining = +(ci.remaining - executed).toFixed(8);
        x = +(x - executed).toFixed(8);
        soldThisRound += executed;
        if (executed < chunk * 0.5) { res.bookGone = true; break; }       // book pulled away — stop hammering it
      }
    }
    res.rounds++;
    if (soldThisRound <= 0) break;
  }
  return res;
}
