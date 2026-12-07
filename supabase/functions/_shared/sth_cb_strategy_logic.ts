// sth_cb_strategy_logic.ts
// Shared STH Cost Basis (STH_CB) trading logic — single source of truth.
// Used by: _shared/sth_cb_simulator.ts (back-tester EF + local lab). A live decision
// generator must import the same `decideSthCb()` so back-test and pipeline never drift.
//
// Base strategy (ChartInspect "STH Line: Trend Band 5% + Capitulation Buy 70%"):
//
//   ratio = price / STH cost basis
//
//   Capitulation latch : ENTER when ratio <= capBuyRatio   (default 0.70)
//                        EXIT  when ratio >= capExitRatio  (default 1.00)
//   Trend latch        : ENTER when ratio >= trendEnterRatio (default 1.05)
//                        EXIT  when ratio <= trendExitRatio  (default 0.95)
//
//   inMarket = capLatch OR trendLatch    (ChartInspect `f5 = f3 || f4`)
//
// Momentum gate (BitWealth refinement): a latch EXIT (a sell) may be deferred until
// momentum turns non-positive — ROC(momoLength) <= momoThreshold.
//
// Position precedence when both latches are set: trend_hold. When the trend latch
// engages, the capitulation latch is released (position "upgraded") so a
// momentum-deferred capitulation exit cannot keep the portfolio in market after the
// trend latch later exits. A capitulation entry releases the trend latch.
//
// Experimental refinements (all OFF unless configured — see SthCbConfig):
//   1. trendExitConfirmDays / exitRocLength  — anti-whipsaw on the trend exit
//   2. capBuyTiers / sellTiers               — scale in / scale out (targetAlloc < 1)
//   3. cbSlopeDays                           — honour trend exit only if the STH CB is flat/falling
//   4. distributeAtSigma (+ disableTrendExit) — exit at an LTH PVR upper band instead of −5 %
//   5. trendReentryRatio                     — cheaper re-entry after a trend exit
//   6. (validation modes live in the simulator / lab, not here)

// ========================================================================================
// TYPES
// ========================================================================================

export interface AllocTier {
  /** price / STH-cost-basis ratio at which this tier triggers */
  ratio: number;
  /** target BTC allocation (0..1) once this tier has triggered */
  alloc: number;
}

export interface SthCbConfig {
  capBuyRatio: number;      // e.g. 0.70
  capExitRatio: number;     // e.g. 1.00
  trendEnterRatio: number;  // e.g. 1.05
  trendExitRatio: number;   // e.g. 0.95
  momoEnabled: boolean;     // master switch for the momentum gate
  momoLength: number;       // ROC look-back in days (e.g. 5)
  momoThreshold: number;    // sell allowed when ROC <= threshold (e.g. 0.0)
  momoOnCapExit: boolean;   // gate the capitulation exit (rule 2)
  momoOnTrendExit: boolean; // gate the trend exit (rule 3)

  // ── Idea 1: anti-whipsaw ──────────────────────────────────────────────────
  /** Require N consecutive closes <= trendExitRatio before the trend exit fires (1 = off). */
  trendExitConfirmDays?: number;
  /** Use a separate (slower) ROC length for the momentum gate on exits; needs `extra.rocExit`. */
  exitRocLength?: number;

  // ── Idea 2: scaling ───────────────────────────────────────────────────────
  /** Scale-in tiers, e.g. [{ratio:0.70,alloc:0.5},{ratio:0.60,alloc:1}]. Replaces capBuyRatio when set. */
  capBuyTiers?: AllocTier[];
  /** Scale-out tiers while in market, e.g. [{ratio:1.5,alloc:0.66},{ratio:2.0,alloc:0.33}]. alloc 0 = full exit. */
  sellTiers?: AllocTier[];

  // ── Idea 3: cost-basis slope filter ──────────────────────────────────────
  /** Trend exit only fires if the STH CB slope over N days <= 0; needs `extra.cbSlope`. */
  cbSlopeDays?: number;

  // ── Idea 4: hybrid distribution at LTH PVR bands ─────────────────────────
  /** Sell everything when price >= the LTH PVR band at this sigma (0.5,1,1.5,2,2.5); needs `extra.bands`. */
  distributeAtSigma?: number;
  /** Skip the −5 % trend exit entirely (pair with distributeAtSigma or sellTiers). */
  disableTrendExit?: boolean;

  // ── Idea 5: re-entry ladder ───────────────────────────────────────────────
  /** After a trend exit, re-enter when ratio >= this (e.g. 1.00) instead of trendEnterRatio. */
  trendReentryRatio?: number;

  // ── Idea 7: σ-adaptive thresholds (needs `extra.sigma`) ───────────────────
  /** When set, thresholds below are interpreted in σ-units: ratio_thr = exp(k·σ_t) (ratio_sigma) or (cb+k·unit)/cb (sth_pvr). */
  sigmaMode?: "ratio_sigma" | "sth_pvr";
  /** ratio_sigma window in days (0 = expanding). */
  sigmaWindow?: number;
  capBuySigma?: number;      // e.g. −1.5  (replaces capBuyRatio)
  capExitSigma?: number;     // e.g.  0.0  (replaces capExitRatio)
  trendEnterSigma?: number;  // e.g. +0.5  (replaces trendEnterRatio)
  trendExitSigma?: number;   // e.g. −0.25 (replaces trendExitRatio)

  // ── Idea 8: momentum re-entry after a trend exit ──────────────────────────
  /** Re-enter (trend) when re-entry is armed and ROC >= this, provided ratio >= trendReentryRatio (default 1.0). */
  reentryRocThreshold?: number;

  // ── Idea 9: minimum hold ───────────────────────────────────────────────────
  /** Ignore every exit rule for N days after an entry. */
  minHoldDays?: number;

  // ── Idea 10: LTH PVR macro filter (needs `extra.bands`) ───────────────────
  /** Block trend entries / re-entries while price >= the LTH PVR band at this sigma. */
  blockEntryAboveSigma?: number;

  // ── Idea 11: capitulation confirmation ────────────────────────────────────
  /** Capitulation buy requires ROC >= this (e.g. 0 = price has stopped falling). */
  capBuyRocThreshold?: number;
  /** Idea 19 (2026-11-06): ROC look-back used ONLY by the capitulation-buy gate (default momoLength); needs `extra.rocCap`. */
  capBuyRocLength?: number;

  // ── Idea 17 (2026-11-06): armed capitulation buy ──────────────────────────
  /**
   * A close ≤ the capitulation level ARMS R1 for this many days. While armed, the buy fires on the first close whose
   * ROC ≥ capBuyRocThreshold even if price has already bounced back above the level. Without it, a V-shaped flush can
   * never satisfy "below the line AND rising" on the same close (Feb-2026: 11 touches of 75 %, no buy, entry at 112 %).
   */
  capBuyArmDays?: number;
  /** While armed, fire only if price ≤ this × STH cost basis (default = capExitRatio: never chase above the exit line). */
  capBuyArmCeilingRatio?: number;

  // ── Idea 18 (2026-11-06): split capitulation entry ─────────────────────────
  /**
   * On the first close ≤ the capitulation level buy this fraction immediately (ungated), then complete to the tier's
   * full allocation once ROC ≥ capBuyRocThreshold while price ≤ capBuyArmCeilingRatio (default capExitRatio).
   * Guarantees participation in a V-bottom while keeping dry powder for a deeper flush. 1 = behave as if ungated.
   */
  capBuyTouchAlloc?: number;

  // ── Idea 20 (2026-12-07): deep-value override (needs `extra.bands`) ────────
  /**
   * While in cash, a close ≤ the LTH PVR band at this sigma (e.g. −1) buys immediately: the capitulation ROC
   * confirmation (idea 11) is waived, so a flush that keeps falling through R1 / R14 is bought without waiting
   * for the bounce. Opt-in; unset = the rule does not exist.
   */
  capBuyDeepLthSigma?: number;
  /** Optional ROC gate for the deep-value buy only (ROC ≥ this, e.g. −0.05 = "not in free-fall"). Unset = ungated. */
  capBuyDeepRocThreshold?: number;
  /** ROC look-back for that gate (needs `extra.rocDeep`; default = the capitulation ROC). */
  capBuyDeepRocLength?: number;

  // ── Idea 12: trailing stop on trend holds (needs `extra.peakRatio`) ───────
  /** Exit a trend hold when price has fallen this fraction from its peak since entry (e.g. 0.25). */
  trailingStopPct?: number;

  // ── Idea 13: no immediate re-entry after a distribution ───────────────────
  /** After an R4 distribution, block trend (re-)entries until ratio <= this (e.g. 1.0 = back at the cost basis). */
  distReentryClearRatio?: number;

  // ── Idea 14: LTH PVR lower bands as capitulation triggers (needs `extra.bands`) ──
  /** Also trigger a capitulation buy when price <= the LTH PVR band at this sigma (0 = mean, −0.5, −1 …). */
  capBuyAtLthSigma?: number;

  // ── v2 — Idea 15: scale OUT at LTH PVR upper bands (needs `extra.bands`) ────
  /** Tiers keyed by LTH PVR sigma, e.g. [{sigma:1.5,alloc:0.75},{sigma:2,alloc:0.5},{sigma:2.5,alloc:0}], OR by a multiple of the STH cost basis,
   *  e.g. [{cbRatio:1.25,alloc:0.3},{cbRatio:1.5,alloc:0}] (v2.2 experiment). Do not mix the two kinds in one ladder. alloc 0 = full exit. Tiers latch per hold. */
  lthSellTiers?: Array<{ sigma?: number; cbRatio?: number; alloc: number }>;
  /** Momentum-gate the partial tiers too (sell only once ROC ≤ momoThreshold). Default false = sell at the band. */
  lthSellMomoGate?: boolean;

  // ── v2 — Idea 16: re-accumulate on the pull-back after a partial scale-out ──
  /** After a partial sell, restore 100 % BTC once price has fallen this fraction from its post-sell peak (e.g. 0.2). */
  dipRebuyPct?: number;
  /** Alternatively / additionally, restore 100 % when price <= this × STH cost basis (e.g. 1.0). */
  dipRebuyAtCbRatio?: number;
  /** Maximum re-accumulations per hold (default unlimited). */
  dipRebuyMax?: number;
  /** Minimum days between a scale-out and a dip re-buy, and between a re-buy and the next scale-out (anti-churn). */
  scaleCooldownDays?: number;
  /** Simulator: when set, also rebalance back to the target whenever drift exceeds this fraction of NAV (constant-mix). Off by default. */
  rebalanceDrift?: number;

  // ── v3 candidates (2026-11-03 audit of run bbef4aaf) ─────────────────────
  /** Idea ①: do not fire R2 / R3 / R12 exits while price ≤ the LTH PVR band at this σ (e.g. −0.5) — "never sell into the zone you'd buy". */
  exitBlockBelowLthSigma?: number;
  /** Idea ②: skip the R3 trend exit when price is ≥ this fraction above the rolling low (V-bottom recovery), e.g. 0.10. Needs `extra.lowN`. */
  exitSkipAboveLowPct?: number;
  /** Idea ②: window (days) of the rolling low used by exitSkipAboveLowPct (default 10). */
  exitLowWindow?: number;
  /** Idea ④: ROC threshold for the momentum gate on the FIRST ladder rung only (e.g. −0.01 or 0); the other rungs keep momoThreshold. */
  lthFirstRungMomoThreshold?: number;

  // ── v2.2 candidates (2026-11-03, "loss-making round-trips" review) ─────────
  /** No-loss ladder: a dip re-buy only when price ≤ last slice price × (1 − pct). 0 = simply below the slice. */
  rebuyBelowLastSellPct?: number;
  /** No-loss ladder: a partial slice only when price ≥ last buy / re-buy price × (1 + pct). 0 = simply above. */
  sliceAboveLastBuyPct?: number;
  /** Re-entry guard: the cheap R5 / R8 re-entries only while price ≤ last exit price × (1 + pct); above that the full R3 entry is required. */
  reentryBelowLastExitPct?: number;
  /** No-loss exit: R2 / R3 exits only when price ≥ last buy price × (1 + pct). Trailing stop, ladder full exit and R4 are unaffected. */
  exitMinGainPct?: number;

  // ── Live-client joining rule (2026-11-04, Policy A) — simulator only, inert in decideSthCb ───
  /**
   * 'immediate' (default, Policy A): the run adopts the strategy's warm-up state on day 0 — buys to the current target
   * allocation if the strategy is in the market, waits in cash otherwise — and deploys later contributions the same way.
   * 'next_signal': cash is held until the strategy's target allocation next INCREASES (a fresh entry or dip re-buy);
   * once the first BTC has been bought the run follows the strategy normally. Mirrors customer_strategies.join_policy.
   */
  joinPolicy?: "immediate" | "next_signal";
}

export interface SthCbState {
  capLatch: boolean;
  trendLatch: boolean;
  /** idea 1: consecutive closes meeting the trend-exit condition */
  exitConfirmCount?: number;
  /** idea 2: number of capitulation tiers hit (0 = none) */
  capTierLevel?: number;
  /** idea 2: number of sell tiers hit (0 = none) */
  sellTierLevel?: number;
  /** idea 5: last exit was a trend exit → cheaper re-entry armed */
  reentryArmed?: boolean;
  /** idea 9: days since the current position was entered */
  holdDays?: number;
  /** idea 12: highest price seen since the current entry */
  peakPx?: number;
  /** idea 13: a distribution happened and price has not yet returned to the clear level */
  distLatch?: boolean;
  /** v2: number of LTH sell tiers hit in the current hold */
  lthTierLevel?: number;
  /** v2: current partial allocation after scale-out (1 = full) */
  scaledAlloc?: number;
  /** v2: highest price since the last partial sell (for dip re-buy) */
  postSellPeak?: number;
  /** v2: re-accumulations done in the current hold */
  dipRebuys?: number;
  /** v2: days since the last scale-out or re-buy (for the cooldown) */
  sinceScaleEvent?: number;
  /** v2.2: signal price of the last buy / re-buy (no-loss rules) */
  lastBuyPx?: number;
  /** v2.2: signal price of the last partial slice (no-loss ladder) */
  lastSlicePx?: number;
  /** v2.2: signal price of the last full exit to cash (re-entry guard) */
  lastExitPx?: number;
  /** idea 17: days the armed capitulation buy remains valid (0 = not armed) */
  capArmDaysLeft?: number;
  /** idea 17: capitulation tier that armed the buy */
  capArmTier?: number;
  /** idea 18: partial allocation held after an unconfirmed touch (undefined = full tier allocation) */
  capTouchAlloc?: number;
}

export type SthCbPosition = "cash" | "cap_hold" | "trend_hold";

/** Optional per-day inputs needed only by the experimental flags. */
export interface SthCbExtraInputs {
  /** ROC over `exitRocLength` days (idea 1) */
  rocExit?: number;
  /** ROC over `capBuyRocLength` days (idea 19) */
  rocCap?: number;
  /** ROC over `capBuyDeepRocLength` days (idea 20) */
  rocDeep?: number;
  /** STH cost basis slope over `cbSlopeDays` (cb[t] / cb[t-N] − 1) (idea 3) */
  cbSlope?: number;
  /** LTH PVR band price levels keyed p050|p100|p150|p200|p250 (ideas 4, 10) */
  bands?: Record<string, number | null | undefined>;
  /** idea 7: σ of ln(px/cb) (ratio_sigma) or $ per σ (sth_pvr) at this close */
  sigma?: number;
  /** idea ②: lowest close over the last `exitLowWindow` days (inclusive of today) */
  lowN?: number;
}

export interface SthCbSignal {
  inMarket: boolean;
  position: SthCbPosition;
  /** Target BTC allocation 0..1 (1 = all-in). Always 0 when position is cash. */
  targetAlloc: number;
  state: SthCbState;
  /** Human-readable rule that fired (or "Hold"). */
  rule: string;
  note: string;
  /** True when an exit condition was met but a gate (momentum / slope / confirm) deferred the sell. */
  sellDeferred: boolean;
  ratio: number;
}

export const DEFAULT_STH_CB_CONFIG: SthCbConfig = {
  capBuyRatio: 0.70,
  capExitRatio: 1.00,
  trendEnterRatio: 1.05,
  trendExitRatio: 0.95,
  momoEnabled: true,
  momoLength: 5,
  momoThreshold: 0.0,
  momoOnCapExit: true,
  momoOnTrendExit: true,
};

export const INITIAL_STH_CB_STATE: SthCbState = { capLatch: false, trendLatch: false };

// ========================================================================================
// HELPERS
// ========================================================================================

export const fin = (x: unknown): boolean => Number.isFinite(Number(x));

export function positionOf(s: SthCbState): SthCbPosition {
  if (s.trendLatch) return "trend_hold";
  if (s.capLatch) return "cap_hold";
  return "cash";
}

/** Simple rate-of-change series: roc[i] = px[i] / px[i-len] - 1 (0 where undefined). */
export function computeRocSeries(prices: number[], len: number): number[] {
  const out = new Array<number>(prices.length).fill(0);
  if (len <= 0) return out;
  for (let i = len; i < prices.length; i++) {
    const now = prices[i];
    const prev = prices[i - len];
    if (now > 0 && prev > 0) out[i] = now / prev - 1;
  }
  return out;
}

/** Map a sigma multiplier to the band column suffix used by lth_pvr.rb_bands_daily. */
export function sigmaKey(sigma: number): string | null {
  const map: Record<string, string> = {
    "-1": "m100", "-0.75": "m075", "-0.5": "m050", "-0.25": "m025", "0": "mean",
    "0.5": "p050", "1": "p100", "1.5": "p150", "2": "p200", "2.5": "p250",
  };
  return map[String(sigma)] ?? null;
}

function capTiers(config: SthCbConfig): AllocTier[] {
  const t = config.capBuyTiers?.length ? [...config.capBuyTiers] : [{ ratio: config.capBuyRatio, alloc: 1 }];
  return t.sort((a, b) => b.ratio - a.ratio); // highest ratio first (hit first on the way down)
}

function sellTiers(config: SthCbConfig): AllocTier[] {
  return (config.sellTiers ?? []).slice().sort((a, b) => a.ratio - b.ratio); // lowest first (hit first on the way up)
}

function allocFor(s: SthCbState, config: SthCbConfig): number {
  if (!s.capLatch && !s.trendLatch) return 0;
  let alloc = 1;
  if (s.capLatch && !s.trendLatch && config.capBuyTiers?.length) {
    const tiers = capTiers(config);
    const lvl = Math.min(s.capTierLevel ?? 0, tiers.length);
    alloc = lvl > 0 ? tiers[lvl - 1].alloc : 0;
  }
  const st = sellTiers(config);
  const sl = Math.min(s.sellTierLevel ?? 0, st.length);
  if (sl > 0) alloc = Math.min(alloc, st[sl - 1].alloc);
  // idea 18: unconfirmed capitulation touch holds only the partial allocation
  if (s.capLatch && !s.trendLatch && typeof s.capTouchAlloc === "number") alloc = Math.min(alloc, s.capTouchAlloc);
  // v2: LTH scale-out (restored to 1 by a dip re-buy via scaledAlloc)
  if (typeof s.scaledAlloc === "number") alloc = Math.min(alloc, s.scaledAlloc);
  return Math.max(0, Math.min(1, alloc));
}

function lthTiers(config: SthCbConfig): Array<{ sigma?: number; cbRatio?: number; alloc: number }> {
  return (config.lthSellTiers ?? []).slice().sort((a, b) => (a.sigma ?? a.cbRatio ?? 0) - (b.sigma ?? b.cbRatio ?? 0));
}
/** Price level of a scale-out tier: LTH PVR band (sigma) or a multiple of the STH cost basis (cbRatio). */
function tierLevel(t: { sigma?: number; cbRatio?: number }, cb: number, bands?: Record<string, number | null | undefined>): number {
  if (typeof t.cbRatio === "number") return cb * t.cbRatio;
  const key = typeof t.sigma === "number" ? sigmaKey(t.sigma) : null;
  return key ? Number(bands?.[key]) : NaN;
}
const tierLabel = (t: { sigma?: number; cbRatio?: number }) => typeof t.cbRatio === "number" ? `${Math.round(t.cbRatio * 100)}% CB` : `+${t.sigma}σ`;

// ========================================================================================
// CORE DECISION
// ========================================================================================

/**
 * Evaluate the STH_CB latches at one daily close.
 *
 * @param px     BTC close price
 * @param cb     STH cost basis (realized price of the <155d cohort)
 * @param roc    ROC(momoLength) at this close (used only when momentum gating is on)
 * @param prev   latch state carried from the previous close
 * @param config strategy thresholds (+ optional experimental flags)
 * @param extra  per-day inputs required by experimental flags (ignored when flags are off)
 */
export function decideSthCb(
  px: number,
  cb: number,
  roc: number,
  prev: SthCbState,
  config: SthCbConfig,
  extra: SthCbExtraInputs = {},
): SthCbSignal {
  const s: SthCbState = {
    capLatch: !!prev?.capLatch,
    trendLatch: !!prev?.trendLatch,
    exitConfirmCount: prev?.exitConfirmCount ?? 0,
    capTierLevel: prev?.capTierLevel ?? (prev?.capLatch ? 1 : 0),
    sellTierLevel: prev?.sellTierLevel ?? 0,
    reentryArmed: !!prev?.reentryArmed,
    holdDays: prev?.holdDays ?? 0,
    peakPx: prev?.peakPx ?? 0,
    distLatch: !!prev?.distLatch,
    lthTierLevel: prev?.lthTierLevel ?? 0,
    scaledAlloc: prev?.scaledAlloc,
    postSellPeak: prev?.postSellPeak ?? 0,
    dipRebuys: prev?.dipRebuys ?? 0,
    sinceScaleEvent: (prev?.sinceScaleEvent ?? 9999) + 1,
    lastBuyPx: prev?.lastBuyPx,
    lastSlicePx: prev?.lastSlicePx,
    lastExitPx: prev?.lastExitPx,
    capArmDaysLeft: prev?.capArmDaysLeft ?? 0,
    capArmTier: prev?.capArmTier ?? 0,
    capTouchAlloc: prev?.capTouchAlloc,
  };
  const wasInMarket = s.capLatch || s.trendLatch;
  if (wasInMarket) {
    s.holdDays = (s.holdDays ?? 0) + 1;
    if (px > (s.peakPx ?? 0)) s.peakPx = px;
    if (typeof s.scaledAlloc === "number" && px > (s.postSellPeak ?? 0)) s.postSellPeak = px;
  }

  if (!(px > 0) || !(cb > 0)) {
    return {
      inMarket: s.capLatch || s.trendLatch,
      position: positionOf(s),
      targetAlloc: allocFor(s, config),
      state: s,
      rule: "Hold",
      note: "Missing price or STH cost basis — state carried forward",
      sellDeferred: false,
      ratio: NaN,
    };
  }

  const ratio = px / cb;
  const pct = (r: number) => `${(r * 100).toFixed(0)}%`;

  // Idea 7: σ-adaptive thresholds — translate σ multipliers into today's ratio thresholds
  const sigmaActive = !!config.sigmaMode && fin(extra.sigma) && Number(extra.sigma) > 0;
  const sigmaRatio = (k: number | undefined, fallback: number): number => {
    if (!sigmaActive || typeof k !== "number") return fallback;
    const sg = Number(extra.sigma);
    return config.sigmaMode === "sth_pvr" ? (cb + k * sg) / cb : Math.exp(k * sg);
  };
  const capBuyRatio = sigmaRatio(config.capBuySigma, config.capBuyRatio);
  const capExitRatio = sigmaRatio(config.capExitSigma, config.capExitRatio);
  const trendEnterRatio = sigmaRatio(config.trendEnterSigma, config.trendEnterRatio);
  const trendExitRatio = sigmaRatio(config.trendExitSigma, config.trendExitRatio);

  // Idea 9: minimum hold — exits are suppressed while the position is younger than N days
  const holdLocked = !!config.minHoldDays && wasInMarket && (s.holdDays ?? 0) < Math.trunc(config.minHoldDays);

  // Idea 10: LTH macro filter — no trend entries while price sits above the LTH PVR +kσ band
  const macroKey = config.blockEntryAboveSigma ? sigmaKey(config.blockEntryAboveSigma) : null;
  const macroLevel = macroKey ? Number(extra.bands?.[macroKey]) : NaN;
  // Idea 13: after a distribution, stay out until price has come back to the clear ratio
  if (s.distLatch && typeof config.distReentryClearRatio === "number" && ratio <= config.distReentryClearRatio) s.distLatch = false;
  const entryBlocked = (fin(macroLevel) && macroLevel > 0 && px >= macroLevel) || (!!s.distLatch && typeof config.distReentryClearRatio === "number");

  // Idea 14: LTH PVR lower band as an additional capitulation trigger
  const lthCapKey = typeof config.capBuyAtLthSigma === "number" ? sigmaKey(config.capBuyAtLthSigma) : null;
  const lthCapLevel = lthCapKey ? Number(extra.bands?.[lthCapKey]) : NaN;
  const lthCapHit = fin(lthCapLevel) && lthCapLevel > 0 && px <= lthCapLevel;
  // Idea 20: deeper LTH PVR band where the capitulation ROC confirmation is waived
  const deepKey = typeof config.capBuyDeepLthSigma === "number" ? sigmaKey(config.capBuyDeepLthSigma) : null;
  const deepLevel = deepKey ? Number(extra.bands?.[deepKey]) : NaN;
  const deepZone = fin(deepLevel) && deepLevel > 0 && px <= deepLevel;

  // Momentum gate: exits use the slower ROC when exitRocLength is configured and supplied
  const useExitRoc = !!config.exitRocLength && fin(extra.rocExit);
  const rocGate = useExitRoc ? Number(extra.rocExit) : roc;
  const momoWeak = !config.momoEnabled || rocGate <= config.momoThreshold;
  const rocTxt = `ROC${useExitRoc ? config.exitRocLength : config.momoLength}=${(rocGate * 100).toFixed(2)}%`;

  // Idea 3: cost-basis slope filter (only applies when configured AND an input is supplied)
  const slopeActive = !!config.cbSlopeDays && fin(extra.cbSlope);
  const slopeOk = !slopeActive || Number(extra.cbSlope) <= 0;

  // Idea ① (2026-11-03): no cash exits while price is already in the LTH capitulation-buy zone
  const exitBlockKey = typeof config.exitBlockBelowLthSigma === "number" ? sigmaKey(config.exitBlockBelowLthSigma) : null;
  const exitBlockLevel = exitBlockKey ? Number(extra.bands?.[exitBlockKey]) : NaN;
  const inBuyZone = fin(exitBlockLevel) && exitBlockLevel > 0 && px <= exitBlockLevel;
  // Idea ② (2026-11-03): a trend exit that only becomes eligible after a V-bottom bounce is skipped
  const recovered = typeof config.exitSkipAboveLowPct === "number" && fin(extra.lowN) && Number(extra.lowN) > 0
    && px >= Number(extra.lowN) * (1 + config.exitSkipAboveLowPct);

  let rule = "Hold";
  let note = `price ${pct(ratio)} of STH CB`;
  let sellDeferred = false;

  const enterCash = () => {
    s.capLatch = false;
    s.trendLatch = false;
    s.capTierLevel = 0;
    s.sellTierLevel = 0;
    s.exitConfirmCount = 0;
    s.holdDays = 0;
    s.peakPx = 0;
    s.lthTierLevel = 0;
    s.scaledAlloc = undefined;
    s.postSellPeak = 0;
    s.dipRebuys = 0;
    s.lastExitPx = px;
    s.lastSlicePx = undefined;
    s.capTouchAlloc = undefined;
  };
  const markEntry = () => { s.holdDays = 0; s.peakPx = px; s.lthTierLevel = 0; s.scaledAlloc = undefined; s.postSellPeak = 0; s.dipRebuys = 0; s.sinceScaleEvent = 9999; s.lastBuyPx = px; s.lastSlicePx = undefined; s.capTouchAlloc = undefined; };
  const cooldownOk = !config.scaleCooldownDays || (s.sinceScaleEvent ?? 9999) >= Math.trunc(config.scaleCooldownDays);
  // v2.2 no-loss rules (all opt-in). Prices compared are signal closes.
  const gainOk = (ref: number | undefined, pct: number | undefined) => typeof pct !== "number" || !(typeof ref === "number" && ref > 0) || px >= ref * (1 + pct);
  const exitGainOk = gainOk(s.lastBuyPx, config.exitMinGainPct);

  // ── Capitulation latch (idea 2 generalises the single 70 % level to tiers) ─
  const cTiers = config.capBuyTiers?.length ? capTiers(config) : [{ ratio: capBuyRatio, alloc: 1 }];
  {
    let hit = cTiers.filter((t) => ratio <= t.ratio).length;
    // idea 14: LTH lower band counts as hitting the first tier (full alloc when there is only one tier)
    const viaLth = hit === 0 && lthCapHit && !s.capLatch && !s.trendLatch;
    if (viaLth) hit = 1;
    // idea 17: a touch arms the buy for N days; an armed close counts as the touched tier while price ≤ the ceiling
    const armDays = config.capBuyArmDays ? Math.trunc(config.capBuyArmDays) : 0;
    let armed = false;
    if (armDays > 0) {
      if (hit > (s.capTierLevel ?? 0)) { s.capArmTier = hit; s.capArmDaysLeft = armDays; }
      else if ((s.capArmDaysLeft ?? 0) > 0) s.capArmDaysLeft = (s.capArmDaysLeft ?? 0) - 1;
      const ceiling = config.capBuyArmCeilingRatio ?? capExitRatio;
      if (hit <= (s.capTierLevel ?? 0) && (s.capArmDaysLeft ?? 0) > 0 && (s.capArmTier ?? 0) > (s.capTierLevel ?? 0) && ratio <= ceiling) {
        hit = s.capArmTier ?? 0;
        armed = true;
      }
    }
    // idea 19: the capitulation gate may use its own (slower) ROC length
    const rocCap = !!config.capBuyRocLength && fin(extra.rocCap) ? Number(extra.rocCap) : roc;
    const rocConfirmed = typeof config.capBuyRocThreshold !== "number" || rocCap >= config.capBuyRocThreshold; // idea 11
    // idea 20: from cash, a close at/below the deep band buys without the confirmation (optionally behind its own ROC floor)
    const rocDeep = !!config.capBuyDeepRocLength && fin(extra.rocDeep) ? Number(extra.rocDeep) : rocCap;
    const viaDeep = deepZone && !rocConfirmed && !s.capLatch && !s.trendLatch
      && (typeof config.capBuyDeepRocThreshold !== "number" || rocDeep >= config.capBuyDeepRocThreshold);
    if (viaDeep && hit === 0) hit = 1;
    const rocOk = rocConfirmed || viaDeep;
    if (hit > (s.capTierLevel ?? 0) && rocOk) {
      const first = !s.capLatch;
      if (first) markEntry();
      s.capLatch = true;
      s.trendLatch = false; // capitulation entry supersedes any (stale) trend hold
      s.capTierLevel = hit;
      s.sellTierLevel = 0;
      s.exitConfirmCount = 0;
      s.reentryArmed = false;
      s.distLatch = false;
      s.capArmDaysLeft = 0;
      s.capArmTier = 0;
      s.capTouchAlloc = undefined;
      rule = viaDeep ? `R20 Capitulation buy (deep LTH ${deepKey})` : viaLth ? `R14 Capitulation buy (LTH ${lthCapKey})` : armed ? (first ? "R17 Capitulation buy (armed)" : `R17 Capitulation tier ${hit} (armed)`) : first ? "R1 Capitulation buy" : `R1 Capitulation tier ${hit}`;
      note = viaDeep ? `price ${px.toFixed(0)} ≤ LTH PVR ${deepKey} ${deepLevel.toFixed(0)} — ROC confirmation waived (ROC ${(rocCap * 100).toFixed(1)}%)`
        : viaLth ? `price ${px.toFixed(0)} ≤ LTH PVR ${lthCapKey} ${lthCapLevel.toFixed(0)}`
        : armed ? `armed at ≤ ${pct(cTiers[hit - 1].ratio)} of STH CB; ROC ${(rocCap * 100).toFixed(1)}% ≥ thr at ${pct(ratio)}`
        : `price ${pct(ratio)} ≤ ${pct(cTiers[hit - 1].ratio)} of STH CB`;
    } else if (hit > (s.capTierLevel ?? 0) && !rocOk && typeof config.capBuyTouchAlloc === "number" && config.capBuyTouchAlloc > 0 && config.capBuyTouchAlloc < 1) {
      // idea 18: unconfirmed touch — take the partial now, complete on confirmation
      const first = !s.capLatch;
      if (first) markEntry();
      s.capLatch = true;
      s.trendLatch = false;
      s.capTierLevel = hit;
      s.sellTierLevel = 0;
      s.exitConfirmCount = 0;
      s.reentryArmed = false;
      s.distLatch = false;
      s.capArmDaysLeft = 0;
      s.capArmTier = 0;
      s.capTouchAlloc = config.capBuyTouchAlloc;
      rule = `R18 Capitulation touch → ${pct(config.capBuyTouchAlloc)} BTC`;
      note = `price ${pct(ratio)} ≤ ${pct(cTiers[hit - 1].ratio)} of STH CB, ROC ${(rocCap * 100).toFixed(1)}% < thr — partial until confirmed`;
    } else if (hit > (s.capTierLevel ?? 0) && !rocOk) {
      // Label the trigger that was actually hit: the LTH band (R14) or the STH-CB line (R1). Display only.
      rule = armed ? "R17 armed (ROC)" : viaLth ? "R14 waiting (ROC)" : "R1 waiting (ROC)";
      note = viaLth
        ? `price ${px.toFixed(0)} ≤ LTH PVR ${lthCapKey} ${lthCapLevel.toFixed(0)} but ROC ${(rocCap * 100).toFixed(1)}% < thr`
        : `price ${pct(ratio)} ${armed ? "armed at" : "≤"} ${pct(cTiers[hit - 1].ratio)} of STH CB but ROC ${(rocCap * 100).toFixed(1)}% < thr`;
    } else if (s.capLatch && !s.trendLatch && typeof s.capTouchAlloc === "number" && rocOk && ratio <= (config.capBuyArmCeilingRatio ?? capExitRatio)) {
      // idea 18: momentum has turned while still below the ceiling — complete the capitulation entry
      s.capTouchAlloc = undefined;
      s.lastBuyPx = px;
      rule = "R18 Capitulation confirm → 100% BTC";
      note = `ROC ${(rocCap * 100).toFixed(1)}% ≥ thr at ${pct(ratio)} of STH CB`;
    } else if (s.capLatch && !s.trendLatch && ratio >= capExitRatio && !holdLocked) {
      const gated = config.momoEnabled && config.momoOnCapExit;
      if (inBuyZone || !exitGainOk) {
        sellDeferred = true;
        rule = inBuyZone ? "R2 deferred (LTH buy zone)" : "R2 deferred (below entry)";
        note = inBuyZone ? `price ${pct(ratio)} ≥ ${pct(capExitRatio)} of STH CB but ≤ LTH ${exitBlockKey} ${exitBlockLevel.toFixed(0)} — holding` : `price ${pct(ratio)} ≥ ${pct(capExitRatio)} of STH CB but ${px.toFixed(0)} < entry ${(s.lastBuyPx ?? 0).toFixed(0)} × ${(1 + (config.exitMinGainPct ?? 0)).toFixed(2)} — holding`;
      } else if (!gated || momoWeak) {
        enterCash();
        rule = "R2 Capitulation exit";
        note = `price ${pct(ratio)} ≥ ${pct(capExitRatio)} of STH CB` + (gated ? ` and ${rocTxt} ≤ thr` : "");
      } else {
        sellDeferred = true;
        rule = "R2 deferred (momentum)";
        note = `price ${pct(ratio)} ≥ ${pct(capExitRatio)} of STH CB but ${rocTxt} > thr — holding`;
      }
    }
  }

  // ── Trend latch ───────────────────────────────────────────────────────────
  // v2.2 re-entry guard: the cheap R5 / R8 re-entries are only allowed while price ≤ last exit × (1 + pct)
  const reentryPriceOk = typeof config.reentryBelowLastExitPct !== "number" || !(typeof s.lastExitPx === "number" && s.lastExitPx > 0) || px <= s.lastExitPx * (1 + config.reentryBelowLastExitPct);
  const ladder = s.reentryArmed && !!config.trendReentryRatio && reentryPriceOk;
  const enterRatio = ladder ? Number(config.trendReentryRatio) : trendEnterRatio;
  // Idea 8: momentum re-entry — armed after a trend exit, fires when ROC recovers (ratio floor = ladder ratio or 1.0)
  const momoReentry = s.reentryArmed && reentryPriceOk && typeof config.reentryRocThreshold === "number" && !s.trendLatch
    && roc >= config.reentryRocThreshold && ratio >= (config.trendReentryRatio ?? 1.0);
  if (!s.trendLatch && (ratio >= enterRatio || momoReentry) && !entryBlocked) {
    const wasCap = s.capLatch;
    s.trendLatch = true;
    s.capLatch = false; // upgrade cap_hold -> trend_hold (releases a deferred R2)
    s.capTierLevel = 0;
    s.sellTierLevel = 0;
    s.exitConfirmCount = 0;
    if (!wasCap) markEntry();
    const viaMomo = momoReentry && ratio < enterRatio;
    s.reentryArmed = false;
    rule = viaMomo ? "R8 Trend re-entry (momentum)" : (ladder && enterRatio !== trendEnterRatio) ? "R5 Trend re-entry (ladder)" : "R3 Trend entry";
    note = viaMomo ? `ROC ${(roc * 100).toFixed(1)}% ≥ thr at ${pct(ratio)} of STH CB` : `price ${pct(ratio)} ≥ ${pct(enterRatio)} of STH CB`;
    sellDeferred = false;
  } else if (!s.trendLatch && (ratio >= enterRatio || momoReentry) && entryBlocked) {
    rule = s.distLatch ? "R13 Entry blocked (post-distribution)" : "R10 Entry blocked (LTH macro)";
    note = s.distLatch ? `waiting for price ≤ ${pct(Number(config.distReentryClearRatio))} of STH CB` : `price ${px.toFixed(0)} ≥ LTH PVR ${macroKey} ${macroLevel.toFixed(0)}`;
  } else if (s.trendLatch && !config.disableTrendExit && ratio <= trendExitRatio && !holdLocked) {
    const confirmDays = Math.max(1, Math.trunc(config.trendExitConfirmDays ?? 1));
    s.exitConfirmCount = (s.exitConfirmCount ?? 0) + 1;
    const confirmed = s.exitConfirmCount >= confirmDays;
    const gated = config.momoEnabled && config.momoOnTrendExit;
    if (confirmed && (!gated || momoWeak) && slopeOk && !inBuyZone && !recovered && exitGainOk) {
      enterCash();
      s.reentryArmed = true;
      rule = "R3 Trend exit";
      note = `price ${pct(ratio)} ≤ ${pct(trendExitRatio)} of STH CB` +
        (confirmDays > 1 ? ` for ${confirmDays} closes` : "") +
        (gated ? ` and ${rocTxt} ≤ thr` : "") +
        (slopeActive ? " and CB slope ≤ 0" : "");
    } else {
      sellDeferred = true;
      const why = !confirmed ? `confirm ${s.exitConfirmCount}/${confirmDays}` : (!slopeOk ? "CB rising" : (gated && !momoWeak) ? "momentum" : inBuyZone ? "LTH buy zone" : !exitGainOk ? "below entry" : "recovered from low");
      rule = `R3 deferred (${why})`;
      note = `price ${pct(ratio)} ≤ ${pct(trendExitRatio)} of STH CB but ${why} — holding`;
    }
  } else if (s.trendLatch) {
    s.exitConfirmCount = 0; // condition not met today → reset the confirmation streak
  }

  // ── Idea 12: trailing stop on trend holds ────────────────────────────────
  if (s.trendLatch && config.trailingStopPct && !holdLocked && !inBuyZone && (s.peakPx ?? 0) > 0) {
    const dd = px / (s.peakPx as number) - 1;
    if (dd <= -config.trailingStopPct) {
      enterCash();
      s.reentryArmed = true;
      rule = `R12 Trailing stop (${Math.round(config.trailingStopPct * 100)}%)`;
      note = `price ${px.toFixed(0)} is ${(dd * 100).toFixed(1)}% below peak`;
      sellDeferred = false;
    }
  }

  // ── Idea 4: distribution at an LTH PVR upper band (any hold type) ─────────
  if ((s.capLatch || s.trendLatch) && config.distributeAtSigma) {
    const key = sigmaKey(config.distributeAtSigma);
    const level = key ? Number(extra.bands?.[key]) : NaN;
    if (fin(level) && level > 0 && px >= level) {
      enterCash();
      s.reentryArmed = false;
      s.distLatch = true;
      rule = `R4 Distribution at +${config.distributeAtSigma}σ`;
      note = `price ${px.toFixed(0)} ≥ LTH PVR ${key} ${level.toFixed(0)}`;
      sellDeferred = false;
    }
  }

  // ── Idea 2: scale-out tiers while in market ───────────────────────────────
  const sTiers = sellTiers(config);
  if ((s.capLatch || s.trendLatch) && sTiers.length) {
    const hit = sTiers.filter((t) => ratio >= t.ratio).length;
    if (hit > (s.sellTierLevel ?? 0)) {
      s.sellTierLevel = hit;
      const tier = sTiers[hit - 1];
      if (tier.alloc <= 0) {
        enterCash();
        s.reentryArmed = false;
        rule = `R6 Sell tier ${hit} (full exit)`;
      } else {
        rule = `R6 Sell tier ${hit} → ${Math.round(tier.alloc * 100)}% BTC`;
      }
      note = `price ${pct(ratio)} ≥ ${pct(tier.ratio)} of STH CB`;
      sellDeferred = false;
    }
  }

  // ── v2 Idea 15: scale OUT at LTH PVR upper bands (or at multiples of the STH cost basis, v2.2) ──
  const lTiers = lthTiers(config);
  let slicedThisTick = false;
  if ((s.capLatch || s.trendLatch) && lTiers.length) {
    let hit = 0;
    for (const t of lTiers) {
      const level = tierLevel(t, cb, extra.bands);
      if (fin(level) && level > 0 && px >= level) hit++;
    }
    if (hit > (s.lthTierLevel ?? 0)) {
      // Idea ④: the first rung may use its own (lighter) momentum threshold
      const rungThr = hit === 1 && typeof config.lthFirstRungMomoThreshold === "number" ? config.lthFirstRungMomoThreshold : config.momoThreshold;
      const gateOk = !config.lthSellMomoGate || !config.momoEnabled || rocGate <= rungThr;
      const tier = lTiers[hit - 1];
      // v2.2 no-loss ladder: a partial slice must clear the last buy / re-buy price (full exits are not held back)
      const sliceGainOk = tier.alloc <= 0 || gainOk(s.lastBuyPx, config.sliceAboveLastBuyPct);
      // A hold that was *entered* above a tier must not scale out on day 1: initialise the level at entry instead
      const freshEntry = (s.holdDays ?? 0) === 0;
      if (freshEntry) {
        s.lthTierLevel = hit;
      } else if (gateOk && sliceGainOk && (cooldownOk || tier.alloc <= 0)) {
        s.lthTierLevel = hit;
        s.sinceScaleEvent = 0;
        if (tier.alloc <= 0) {
          enterCash();
          s.reentryArmed = false;
          s.distLatch = true;
          rule = `R15 LTH scale-out tier ${hit} (full exit at ${tierLabel(tier)})`;
        } else {
          s.scaledAlloc = tier.alloc;
          s.postSellPeak = px;
          s.lastSlicePx = px;
          slicedThisTick = true;
          rule = `R15 LTH scale-out tier ${hit} → ${Math.round(tier.alloc * 100)}% BTC (${tierLabel(tier)})`;
        }
        note = `price ${px.toFixed(0)} ≥ ${typeof tier.cbRatio === "number" ? "" : "LTH PVR "}${tierLabel(tier)}`;
        sellDeferred = false;
      } else {
        sellDeferred = true;
        rule = `R15 deferred (${!gateOk ? "momentum" : !sliceGainOk ? "below last buy" : "cooldown"})`;
        note = `price above ${tierLabel(tier)} but ${!gateOk ? rocTxt + " > thr" : !sliceGainOk ? `${px.toFixed(0)} < last buy ${(s.lastBuyPx ?? 0).toFixed(0)}` : "cooldown"} — holding`;
      }
    }
  }

  // ── v2 Idea 16: re-accumulate on the pull-back after a partial scale-out ──
  // Never in the same tick as the slice it would reverse: `cooldownOk` was evaluated before R15 ran, and the
  // ≤ dipRebuyAtCbRatio trigger can be true at the moment of a slice — without this guard the slice is silently
  // cancelled while still consuming a re-buy and resetting the cooldown / tier level (bug found 2026-11-03).
  // v2.2 no-loss ladder: the re-buy must be below the last slice price × (1 − rebuyBelowLastSellPct).
  const rebuyPriceOk = typeof config.rebuyBelowLastSellPct !== "number" || !(typeof s.lastSlicePx === "number" && s.lastSlicePx > 0) || px <= s.lastSlicePx * (1 - config.rebuyBelowLastSellPct);
  if (!slicedThisTick && rebuyPriceOk && (s.capLatch || s.trendLatch) && typeof s.scaledAlloc === "number" && s.scaledAlloc < 1
    && (typeof config.dipRebuyPct === "number" || typeof config.dipRebuyAtCbRatio === "number")
    && (config.dipRebuyMax == null || (s.dipRebuys ?? 0) < config.dipRebuyMax) && cooldownOk) {
    const peak = s.postSellPeak ?? px;
    const dd = peak > 0 ? px / peak - 1 : 0;
    const byDip = typeof config.dipRebuyPct === "number" && dd <= -config.dipRebuyPct;
    const byCb = typeof config.dipRebuyAtCbRatio === "number" && ratio <= config.dipRebuyAtCbRatio;
    if (byDip || byCb) {
      s.scaledAlloc = 1;
      s.dipRebuys = (s.dipRebuys ?? 0) + 1;
      s.sinceScaleEvent = 0;
      s.lastBuyPx = px;
      // Allow the SAME tiers to fire again on the next leg up: reset the tier level to the tiers still below price
      s.lthTierLevel = 0;
      rule = `R16 Dip re-buy → 100% BTC`;
      note = byDip ? `price ${(dd * 100).toFixed(1)}% below post-sell peak ${peak.toFixed(0)}` : `price ${pct(ratio)} ≤ ${pct(Number(config.dipRebuyAtCbRatio))} of STH CB`;
      sellDeferred = false;
    }
  }

  return {
    inMarket: s.capLatch || s.trendLatch,
    position: positionOf(s),
    targetAlloc: allocFor(s, config),
    state: s,
    rule,
    note,
    sellDeferred,
    ratio,
  };
}

/**
 * Replay a history of closes to seed the latch state at a given start.
 * Returns the state after the last row. Only the base inputs are derived here;
 * the simulator's replay also derives the experimental inputs.
 */
export function warmupSthCbState(
  rows: Array<{ px: number; cb: number }>,
  config: SthCbConfig,
  initial: SthCbState = INITIAL_STH_CB_STATE,
): SthCbState {
  const roc = computeRocSeries(rows.map((r) => r.px), config.momoLength);
  let s: SthCbState = { ...initial };
  for (let i = 0; i < rows.length; i++) {
    s = decideSthCb(rows[i].px, rows[i].cb, roc[i], s, config).state;
  }
  return s;
}
