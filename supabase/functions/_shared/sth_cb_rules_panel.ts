// sth_cb_rules_panel.ts
// ===========================================================================
// Live "rules & distances" snapshot for the STH_CB strategy tracker.
//
// Pure function: given the latch state and the inputs at the latest close
// (exactly what decideSthCb() saw), describe every rule the configuration
// enables — what it does, its parameters, the live value of each parameter's
// input, how far price is from the trigger and whether a gate is holding it.
//
// Written by ef_sth_cb_tracker into sth_cb.tracker_daily.rules_snapshot on the
// latest row; rendered by the Admin UI (On-Chain Charts → Strategy Tracker).
//
// This module must NOT make decisions — it only *reports* the same conditions
// decideSthCb() evaluates. Keep the condition text in sync with that file.
// ===========================================================================

import { fin, sigmaKey, SthCbConfig, SthCbExtraInputs, SthCbPosition, SthCbSignal, SthCbState } from "./sth_cb_strategy_logic.ts";

export type RuleStatus =
  | "fired"      // this rule produced today's signal
  | "deferred"   // trigger met but a gate (momentum / slope / min-hold / no-loss / cooldown) is holding it
  | "blocked"    // trigger met but an explicit block (LTH macro, post-distribution) prevents it
  | "watch"      // applies to the current position; not yet triggered
  | "n/a";       // does not apply to the current position (e.g. exits while in cash)

export interface RuleParam {
  key: string;
  label: string;
  /** Configured threshold, human-readable (e.g. "≤ 75% of STH CB", "ROC(3) ≥ 0.0%") */
  threshold: string;
  /** Live value of the same quantity (e.g. "91%", "−7.7%") */
  live: string;
  /** Signed % move in BTC price needed to meet this condition (null when not price-based or unknown) */
  distance_pct: number | null;
  /** Is the condition currently satisfied? (null = not evaluable) */
  met: boolean | null;
  /** Price level that would satisfy a price-based condition */
  level_usd?: number | null;
  /** true when this parameter is a gate (secondary condition), false when it is the trigger */
  gate: boolean;
  /** ROC conditions only: the price the NEXT close must reach for this condition to be met (null = history unavailable) */
  roc_flip?: RocFlip | null;
}

/**
 * ROC(len) at the next close = nextClose / close[len−1 days before the latest close] − 1, so the condition
 * "ROC dir threshold" becomes "nextClose dir ref_px × (1 + threshold)". Pure arithmetic on closes already known.
 */
export interface RocFlip {
  len: number;
  dir: "≥" | "≤";
  threshold: number;
  /** Price the next close must be at/above (≥) or at/below (≤) */
  next_close_usd: number;
  /** The close the next ROC will be measured against */
  ref_date: string;
  ref_px: number;
  /** Would the condition be met if the next close equalled the latest close? */
  met_if_flat: boolean;
  /** Signed % move from the latest close to `next_close_usd` */
  distance_pct: number | null;
}

export interface RuleCard {
  id: string;
  name: string;
  kind: "entry" | "exit" | "scale" | "gate";
  description: string;
  status: RuleStatus;
  /** Signed % move in BTC price to the rule's primary trigger (null when not price-based) */
  distance_pct: number | null;
  /** One-line explanation of the status (e.g. which gate is holding) */
  status_note: string;
  params: RuleParam[];
}

export interface RulesSnapshot {
  version: 1;
  close_date: string;
  position: SthCbPosition;
  held_alloc: number;
  target_alloc: number;
  signal_rule: string;
  inputs: {
    px: number; cb: number; ratio: number;
    roc: number; roc_len: number;
    roc_cap: number | null; roc_cap_len: number | null;
    /** Next-close price at which each ROC crosses zero (turns positive at/above it) */
    roc_zero: RocFlip | null; roc_cap_zero: RocFlip | null;
    cb_slope: number | null; cb_slope_days: number | null;
    hold_days: number; peak_px: number | null; last_buy_px: number | null; last_exit_px: number | null;
    scaled_alloc: number | null; post_sell_peak: number | null; dip_rebuys: number; lth_tier_level: number;
    reentry_armed: boolean; dist_latch: boolean;
    bands: Record<string, number | null>;
  };
  rules: RuleCard[];
}

const pct = (r: number, d = 0) => `${(r * 100).toFixed(d)}%`;
const spct = (r: number, d = 1) => `${r >= 0 ? "+" : ""}${(r * 100).toFixed(d)}%`;
const usd = (v: number) => `$${Math.round(v).toLocaleString("en-US")}`;
const dist = (level: number, px: number): number | null => (fin(level) && level > 0 && px > 0) ? level / px - 1 : null;
const sigmaLabel = (s: number) => `${s >= 0 ? "+" : "−"}${Math.abs(s)}σ`;

export function buildRulesSnapshot(
  config: SthCbConfig,
  state: SthCbState,
  signal: SthCbSignal,
  inp: { close_date: string; px: number; cb: number; roc: number; extra: SthCbExtraInputs; position: SthCbPosition; held_alloc: number; recent_closes?: Array<{ date: string; px: number }> },
): RulesSnapshot {
  const { px, cb, roc, extra, position } = inp;
  // Next-close flip level for a ROC condition. closes[n−1] is the latest close, so the next close's ROC(len)
  // is measured against closes[n−len].
  const closes = inp.recent_closes ?? [];
  const rocFlip = (len: number, threshold: number, dir: "≥" | "≤"): RocFlip | null => {
    const ref = closes[closes.length - Math.trunc(len)];
    if (!ref || !(ref.px > 0) || closes.at(-1)?.date !== inp.close_date) return null;
    const level = ref.px * (1 + threshold);
    return { len: Math.trunc(len), dir, threshold, next_close_usd: level, ref_date: ref.date, ref_px: ref.px, met_if_flat: dir === "≥" ? px >= level : px <= level, distance_pct: dist(level, px) };
  };
  const ratio = cb > 0 ? px / cb : NaN;
  const inMarket = position !== "cash";
  const bands: Record<string, number | null> = {};
  for (const k of ["m100", "m075", "m050", "m025", "mean", "p050", "p100", "p150", "p200", "p250"]) {
    const v = Number(extra.bands?.[k]);
    bands[k] = fin(v) && v > 0 ? v : null;
  }
  const band = (sigma: number | undefined): number | null => {
    const k = typeof sigma === "number" ? sigmaKey(sigma) : null;
    return k ? bands[k] : null;
  };
  // "fired" = the rule actually produced today's action. The engine also emits non-action rule strings for the SAME
  // prefix ("R1 waiting (ROC)", "R14 waiting (ROC)", "R17 armed (ROC)", "R2/R3/R15 deferred (…)"), so match on the
  // exact prefix followed by a space AND exclude the waiting/deferred/armed/blocked forms.
  const fired = (prefix: string) => {
    const r = signal.rule;
    if (!(r === prefix || r.startsWith(prefix + " "))) return false;
    return !/\b(waiting|deferred|armed|blocked)\b/i.test(r.slice(prefix.length));
  };
  const waitingOn = (id: "R1" | "R14") => signal.rule === `${id} waiting (ROC)`;
  const deferredBy = (prefix: string) => signal.rule.startsWith(`${prefix} deferred`) ? signal.rule.replace(/^.*\((.*)\)$/, "$1") : null;

  // Shared inputs
  const rocLen = config.momoLength;
  const rocCapLen = config.capBuyRocLength ? Math.trunc(config.capBuyRocLength) : null;
  const rocCap = rocCapLen && fin(extra.rocCap) ? Number(extra.rocCap) : roc;
  const cbSlope = config.cbSlopeDays && fin(extra.cbSlope) ? Number(extra.cbSlope) : null;
  const holdDays = state.holdDays ?? 0;
  const minHold = config.minHoldDays ? Math.trunc(config.minHoldDays) : 0;
  const holdLocked = minHold > 0 && inMarket && holdDays < minHold;
  const momoOk = !config.momoEnabled || roc <= config.momoThreshold;        // sells allowed when momentum weak
  const slopeOk = cbSlope == null || cbSlope <= 0;

  const rules: RuleCard[] = [];
  const card = (c: Omit<RuleCard, "status_note"> & { status_note?: string }) => { rules.push({ status_note: "", ...c }); };

  // Gate helpers as RuleParam rows
  const momoGateParam = (): RuleParam => ({
    key: "momo", label: `Momentum gate · ROC(${rocLen}d)`, gate: true,
    threshold: `≤ ${spct(config.momoThreshold)}`, live: spct(roc), distance_pct: null, met: momoOk,
    roc_flip: rocFlip(rocLen, config.momoThreshold, "≤"),
  });
  const minHoldParam = (): RuleParam => ({
    key: "minHold", label: "Minimum hold", gate: true,
    threshold: `≥ ${minHold} days in position`, live: `${holdDays} days`, distance_pct: null, met: !holdLocked,
  });

  // ── R1 / R14 — capitulation buy ───────────────────────────────────────────
  {
    const tiers = config.capBuyTiers?.length ? [...config.capBuyTiers].sort((a, b) => b.ratio - a.ratio) : [{ ratio: config.capBuyRatio, alloc: 1 }];
    const nextTier = tiers[Math.min(state.capTierLevel ?? 0, tiers.length - 1)];
    const level = cb * nextTier.ratio;
    const rocOk = typeof config.capBuyRocThreshold !== "number" || rocCap >= config.capBuyRocThreshold;
    const applies = !inMarket || (position === "cap_hold" && (state.capTierLevel ?? 0) < tiers.length);
    const priceMet = ratio <= nextTier.ratio;
    const params: RuleParam[] = [{
      key: "capBuyRatio", label: "Price vs STH cost basis", gate: false,
      threshold: `≤ ${pct(nextTier.ratio)} of STH CB (${usd(level)})`, live: `${pct(ratio)} (${usd(px)})`,
      distance_pct: dist(level, px), met: priceMet, level_usd: level,
    }];
    if (typeof config.capBuyRocThreshold === "number") {
      params.push({
        key: "capBuyRoc", label: `Capitulation confirmation · ROC(${rocCapLen ?? rocLen}d)`, gate: true,
        threshold: `≥ ${spct(config.capBuyRocThreshold)} (price has stopped falling)`, live: spct(rocCap), distance_pct: null, met: rocOk,
        roc_flip: rocFlip(rocCapLen ?? rocLen, config.capBuyRocThreshold, "≥"),
      });
    }
    const status: RuleStatus = !applies ? "n/a" : fired("R1") ? "fired" : (waitingOn("R1") || (priceMet && !rocOk)) ? "deferred" : "watch";
    card({
      id: "R1", name: tiers.length > 1 ? `Capitulation buy (tier ${(state.capTierLevel ?? 0) + 1})` : "Capitulation buy", kind: "entry",
      description: `Go ${pct(nextTier.alloc)} BTC when price closes at or below ${pct(nextTier.ratio)} of the short-term-holder cost basis` + (typeof config.capBuyRocThreshold === "number" ? ` and the ${rocCapLen ?? rocLen}-day rate of change has turned non-negative (the flush has stopped).` : "."),
      status, distance_pct: dist(level, px), params,
      status_note: status === "deferred" ? `price is below the line but ROC(${rocCapLen ?? rocLen}) ${spct(rocCap)} is still falling — waiting for the bounce` : status === "n/a" ? "entry rule — not evaluated while in the market" : "",
    });

    if (typeof config.capBuyAtLthSigma === "number") {
      const lvl = band(config.capBuyAtLthSigma);
      const met = lvl != null && px <= lvl;
      const st: RuleStatus = !applies || inMarket ? "n/a" : fired("R14") ? "fired" : (waitingOn("R14") || (met && !rocOk)) ? "deferred" : "watch";
      card({
        id: "R14", name: `Capitulation buy at LTH PVR ${sigmaLabel(config.capBuyAtLthSigma)}`, kind: "entry",
        description: `Alternative capitulation trigger: go all-in when price closes at or below the long-term-holder PVR ${sigmaLabel(config.capBuyAtLthSigma)} band (same ROC confirmation as R1).`,
        status: st, distance_pct: lvl != null ? dist(lvl, px) : null,
        params: [
          { key: "capBuyAtLthSigma", label: `LTH PVR ${sigmaLabel(config.capBuyAtLthSigma)} band`, gate: false, threshold: lvl != null ? `price ≤ ${usd(lvl)}` : "band unavailable", live: usd(px), distance_pct: lvl != null ? dist(lvl, px) : null, met: lvl != null ? met : null, level_usd: lvl },
          ...(typeof config.capBuyRocThreshold === "number" ? [{ key: "capBuyRoc", label: `Capitulation confirmation · ROC(${rocCapLen ?? rocLen}d)`, gate: true, threshold: `≥ ${spct(config.capBuyRocThreshold)}`, live: spct(rocCap), distance_pct: null, met: rocOk, roc_flip: rocFlip(rocCapLen ?? rocLen, config.capBuyRocThreshold, "≥") }] : []),
        ],
        status_note: st === "deferred" ? "below the band but ROC still negative" : st === "n/a" ? "entry rule — not evaluated while in the market" : "",
      });
    }
  }

  // ── R3 entry / R5 / R8 re-entries / R10 / R13 blocks ─────────────────────
  {
    const macroLvl = typeof config.blockEntryAboveSigma === "number" ? band(config.blockEntryAboveSigma) : null;
    const macroBlocked = macroLvl != null && px >= macroLvl;
    const distBlocked = !!state.distLatch && typeof config.distReentryClearRatio === "number";
    const entryBlocked = macroBlocked || distBlocked;
    const armed = !!state.reentryArmed;
    const ladderRatio = armed && config.trendReentryRatio ? Number(config.trendReentryRatio) : null;
    const enterRatio = ladderRatio ?? config.trendEnterRatio;
    const level = cb * enterRatio;
    const applies = !inMarket || position === "cap_hold";
    const priceMet = ratio >= enterRatio;
    const blockParams: RuleParam[] = [];
    if (macroLvl != null) blockParams.push({ key: "blockEntryAboveSigma", label: `Macro block · LTH PVR ${sigmaLabel(config.blockEntryAboveSigma!)}`, gate: true, threshold: `price < ${usd(macroLvl)}`, live: usd(px), distance_pct: dist(macroLvl, px), met: !macroBlocked, level_usd: macroLvl });
    if (typeof config.distReentryClearRatio === "number") blockParams.push({ key: "distReentryClearRatio", label: "Post-distribution block", gate: true, threshold: state.distLatch ? `clears when price ≤ ${pct(config.distReentryClearRatio)} of STH CB (${usd(cb * config.distReentryClearRatio)})` : "not armed", live: state.distLatch ? `${pct(ratio)} — blocked` : "clear", distance_pct: state.distLatch ? dist(cb * config.distReentryClearRatio, px) : null, met: !distBlocked });

    const st: RuleStatus = !applies ? "n/a" : (fired("R3 Trend entry") || fired("R5")) ? "fired" : (priceMet && entryBlocked) ? "blocked" : "watch";
    card({
      id: ladderRatio != null ? "R5" : "R3e", name: ladderRatio != null ? "Trend re-entry (ladder)" : "Trend entry", kind: "entry",
      description: ladderRatio != null
        ? `After a trend exit the re-entry is cheaper: go all-in when price closes at or above ${pct(enterRatio)} of the STH cost basis (instead of ${pct(config.trendEnterRatio)}).`
        : `Go all-in when price closes at or above ${pct(config.trendEnterRatio)} of the short-term-holder cost basis — the market is paying a premium to recent buyers (trend confirmed).`,
      status: st, distance_pct: dist(level, px),
      params: [{ key: "trendEnterRatio", label: "Price vs STH cost basis", gate: false, threshold: `≥ ${pct(enterRatio)} of STH CB (${usd(level)})`, live: `${pct(ratio)} (${usd(px)})`, distance_pct: dist(level, px), met: priceMet, level_usd: level }, ...blockParams],
      status_note: st === "blocked" ? (macroBlocked ? `price is above the LTH ${sigmaLabel(config.blockEntryAboveSigma!)} band — no entries up here` : `post-distribution block — waiting for price ≤ ${pct(config.distReentryClearRatio!)} of STH CB`) : st === "n/a" ? "entry rule — not evaluated while in a trend hold" : armed ? "re-entry armed after the last trend exit" : "",
    });

    if (typeof config.reentryRocThreshold === "number") {
      const floor = config.trendReentryRatio ?? 1.0;
      const rocMet = roc >= config.reentryRocThreshold;
      const floorMet = ratio >= floor;
      const st8: RuleStatus = !applies || !armed ? "n/a" : fired("R8") ? "fired" : (rocMet && floorMet && entryBlocked) ? "blocked" : "watch";
      card({
        id: "R8", name: "Trend re-entry (momentum)", kind: "entry",
        description: `While re-entry is armed (after a trend exit), go all-in as soon as the ${rocLen}-day rate of change is at least ${spct(config.reentryRocThreshold)} and price is at or above ${pct(floor)} of the STH cost basis.`,
        status: st8, distance_pct: floorMet ? null : dist(cb * floor, px),
        params: [
          { key: "reentryRocThreshold", label: `ROC(${rocLen}d)`, gate: false, threshold: `≥ ${spct(config.reentryRocThreshold)}`, live: spct(roc), distance_pct: null, met: rocMet, roc_flip: rocFlip(rocLen, config.reentryRocThreshold, "≥") },
          { key: "trendReentryRatio", label: "Price floor vs STH CB", gate: true, threshold: `≥ ${pct(floor)} of STH CB (${usd(cb * floor)})`, live: pct(ratio), distance_pct: dist(cb * floor, px), met: floorMet, level_usd: cb * floor },
          ...blockParams,
        ],
        status_note: st8 === "n/a" ? (armed ? "entry rule — not evaluated in a trend hold" : "only armed after a trend exit (R3 / R12)") : "",
      });
    }
  }

  // ── R2 — capitulation exit (cap_hold only) ────────────────────────────────
  {
    const level = cb * config.capExitRatio;
    const applies = position === "cap_hold";
    const priceMet = ratio >= config.capExitRatio;
    const gated = config.momoEnabled && config.momoOnCapExit;
    const why = deferredBy("R2");
    const st: RuleStatus = !applies ? "n/a" : fired("R2 Capitulation exit") ? "fired" : why ? "deferred" : (priceMet && holdLocked) ? "deferred" : "watch";
    card({
      id: "R2", name: "Capitulation exit", kind: "exit",
      description: `From a capitulation hold, sell everything when price recovers to ${pct(config.capExitRatio)} of the STH cost basis` + (gated ? ` — but only once ${rocLen}-day momentum has turned weak (≤ ${spct(config.momoThreshold)}), so a strong recovery is ridden instead of sold into.` : "."),
      status: st, distance_pct: dist(level, px),
      params: [
        { key: "capExitRatio", label: "Price vs STH cost basis", gate: false, threshold: `≥ ${pct(config.capExitRatio)} of STH CB (${usd(level)})`, live: `${pct(ratio)} (${usd(px)})`, distance_pct: dist(level, px), met: priceMet, level_usd: level },
        ...(gated ? [momoGateParam()] : []),
        ...(minHold > 0 ? [minHoldParam()] : []),
      ],
      status_note: st === "deferred" ? `trigger met but held by ${why ?? "minimum hold"}` : st === "n/a" ? (inMarket ? "only applies to a capitulation hold (current hold is trend)" : "exit rule — not evaluated while in cash") : "",
    });
  }

  // ── R3 — trend exit (trend_hold only) ─────────────────────────────────────
  if (!config.disableTrendExit) {
    const level = cb * config.trendExitRatio;
    const applies = position === "trend_hold";
    const priceMet = ratio <= config.trendExitRatio;
    const gated = config.momoEnabled && config.momoOnTrendExit;
    const confirmDays = Math.max(1, Math.trunc(config.trendExitConfirmDays ?? 1));
    const why = deferredBy("R3");
    const st: RuleStatus = !applies ? "n/a" : fired("R3 Trend exit") ? "fired" : why ? "deferred" : (priceMet && (holdLocked || (gated && !momoOk) || !slopeOk)) ? "deferred" : "watch";
    const params: RuleParam[] = [
      { key: "trendExitRatio", label: "Price vs STH cost basis", gate: false, threshold: `≤ ${pct(config.trendExitRatio)} of STH CB (${usd(level)})`, live: `${pct(ratio)} (${usd(px)})`, distance_pct: dist(level, px), met: priceMet, level_usd: level },
    ];
    if (confirmDays > 1) params.push({ key: "trendExitConfirmDays", label: "Consecutive closes below", gate: true, threshold: `${confirmDays} closes`, live: `${state.exitConfirmCount ?? 0}`, distance_pct: null, met: (state.exitConfirmCount ?? 0) >= confirmDays });
    if (gated) params.push(momoGateParam());
    if (config.cbSlopeDays) params.push({ key: "cbSlopeDays", label: `STH cost-basis slope (${config.cbSlopeDays}d)`, gate: true, threshold: "≤ 0 (cost basis flat or falling)", live: cbSlope == null ? "–" : spct(cbSlope), distance_pct: null, met: slopeOk });
    if (minHold > 0) params.push(minHoldParam());
    card({
      id: "R3", name: "Trend exit", kind: "exit",
      description: `From a trend hold, sell everything when price closes at or below ${pct(config.trendExitRatio)} of the STH cost basis (recent buyers are under water)` + (gated ? `, once ${rocLen}-day momentum is weak (≤ ${spct(config.momoThreshold)})` : "") + (config.cbSlopeDays ? ` and the cost basis itself has stopped rising over ${config.cbSlopeDays} days` : "") + ".",
      status: st, distance_pct: dist(level, px), params,
      status_note: st === "deferred" ? `trigger met but held by ${why ?? (holdLocked ? "minimum hold" : !slopeOk ? "rising cost basis" : "momentum")}` : st === "n/a" ? (inMarket ? "only applies to a trend hold (current hold is capitulation)" : "exit rule — not evaluated while in cash") : "",
    });
  }

  // ── R12 — trailing stop ───────────────────────────────────────────────────
  if (config.trailingStopPct) {
    const peak = state.peakPx ?? 0;
    const applies = position === "trend_hold" && peak > 0;
    const dd = peak > 0 ? px / peak - 1 : 0;
    const level = peak * (1 - config.trailingStopPct);
    const met = dd <= -config.trailingStopPct;
    const st: RuleStatus = !applies ? "n/a" : fired("R12") ? "fired" : (met && holdLocked) ? "deferred" : "watch";
    card({
      id: "R12", name: `Trailing stop (${Math.round(config.trailingStopPct * 100)}%)`, kind: "exit",
      description: `Safety net for a trend hold: sell everything if price closes ${Math.round(config.trailingStopPct * 100)}% or more below its highest close since entry.`,
      status: st, distance_pct: applies ? dist(level, px) : null,
      params: [
        { key: "trailingStopPct", label: "Drawdown from peak since entry", gate: false, threshold: `≤ −${Math.round(config.trailingStopPct * 100)}%` + (applies ? ` (${usd(level)})` : ""), live: peak > 0 ? `${spct(dd)} (peak ${usd(peak)})` : "–", distance_pct: applies ? dist(level, px) : null, met: applies ? met : null, level_usd: applies ? level : null },
        ...(minHold > 0 ? [minHoldParam()] : []),
      ],
      status_note: st === "n/a" ? "only applies to a trend hold" : "",
    });
  }

  // ── R4 — distribution at an LTH band (if configured) ──────────────────────
  if (config.distributeAtSigma) {
    const lvl = band(config.distributeAtSigma);
    const met = lvl != null && px >= lvl;
    const st: RuleStatus = !inMarket ? "n/a" : fired("R4") ? "fired" : "watch";
    card({
      id: "R4", name: `Distribution at LTH PVR ${sigmaLabel(config.distributeAtSigma)}`, kind: "exit",
      description: `Sell everything when price reaches the long-term-holder PVR ${sigmaLabel(config.distributeAtSigma)} band.`,
      status: st, distance_pct: lvl != null ? dist(lvl, px) : null,
      params: [{ key: "distributeAtSigma", label: `LTH PVR ${sigmaLabel(config.distributeAtSigma)} band`, gate: false, threshold: lvl != null ? `price ≥ ${usd(lvl)}` : "band unavailable", live: usd(px), distance_pct: lvl != null ? dist(lvl, px) : null, met: lvl != null ? met : null, level_usd: lvl }],
      status_note: st === "n/a" ? "exit rule — not evaluated while in cash" : "",
    });
  }

  // ── R15 — LTH PVR scale-out ladder ────────────────────────────────────────
  const lTiers = (config.lthSellTiers ?? []).slice().sort((a, b) => (a.sigma ?? a.cbRatio ?? 0) - (b.sigma ?? b.cbRatio ?? 0));
  if (lTiers.length) {
    const lvlOf = (t: { sigma?: number; cbRatio?: number }) => typeof t.cbRatio === "number" ? cb * t.cbRatio : band(t.sigma);
    const labelOf = (t: { sigma?: number; cbRatio?: number }) => typeof t.cbRatio === "number" ? `${Math.round(t.cbRatio * 100)}% of STH CB` : `LTH PVR ${sigmaLabel(t.sigma!)}`;
    const nextIdx = Math.min(state.lthTierLevel ?? 0, lTiers.length - 1);
    const next = lTiers[nextIdx];
    const nextLvl = lvlOf(next);
    const exhausted = (state.lthTierLevel ?? 0) >= lTiers.length;
    const applies = inMarket && !exhausted;
    const priceMet = nextLvl != null && px >= nextLvl;
    const gateOn = !!config.lthSellMomoGate && config.momoEnabled;
    const rungThr = nextIdx === 0 && typeof config.lthFirstRungMomoThreshold === "number" ? config.lthFirstRungMomoThreshold : config.momoThreshold;
    const gateOk = !gateOn || roc <= rungThr;
    const sliceGainOk = next.alloc <= 0 || typeof config.sliceAboveLastBuyPct !== "number" || !(state.lastBuyPx && state.lastBuyPx > 0) || px >= state.lastBuyPx * (1 + config.sliceAboveLastBuyPct);
    const cooldownOk = !config.scaleCooldownDays || (state.sinceScaleEvent ?? 9999) >= Math.trunc(config.scaleCooldownDays);
    const why = deferredBy("R15");
    const st: RuleStatus = !applies ? "n/a" : fired("R15 LTH scale-out") ? "fired" : why ? "deferred" : (priceMet && (!gateOk || !sliceGainOk || !cooldownOk)) ? "deferred" : "watch";
    const params: RuleParam[] = [
      { key: "lthSellTiers", label: `Next rung · ${labelOf(next)} → ${Math.round(next.alloc * 100)}% BTC`, gate: false, threshold: nextLvl != null ? `price ≥ ${usd(nextLvl)}` : "band unavailable", live: usd(px), distance_pct: nextLvl != null ? dist(nextLvl, px) : null, met: nextLvl != null ? priceMet : null, level_usd: nextLvl },
    ];
    if (gateOn) params.push({ key: "lthSellMomoGate", label: `Momentum gate · ROC(${rocLen}d)`, gate: true, threshold: `≤ ${spct(rungThr)}`, live: spct(roc), distance_pct: null, met: gateOk, roc_flip: rocFlip(rocLen, rungThr, "≤") });
    if (typeof config.sliceAboveLastBuyPct === "number" && next.alloc > 0) params.push({ key: "sliceAboveLastBuyPct", label: "No-loss slice · price vs last buy", gate: true, threshold: state.lastBuyPx ? `≥ ${usd(state.lastBuyPx * (1 + config.sliceAboveLastBuyPct))}` : "no buy recorded", live: usd(px), distance_pct: state.lastBuyPx ? dist(state.lastBuyPx * (1 + config.sliceAboveLastBuyPct), px) : null, met: sliceGainOk });
    if (config.scaleCooldownDays) params.push({ key: "scaleCooldownDays", label: "Cooldown since last slice / re-buy", gate: true, threshold: `≥ ${config.scaleCooldownDays} days`, live: `${Math.min(state.sinceScaleEvent ?? 9999, 9999)} days`, distance_pct: null, met: cooldownOk });
    card({
      id: "R15", name: "Scale-out ladder", kind: "scale",
      description: `Take profit in steps as price climbs through the long-term-holder PVR bands: ${lTiers.map((t) => `${labelOf(t).replace("LTH PVR ", "")} → ${Math.round(t.alloc * 100)}% BTC`).join(", ")}.` + (gateOn ? ` Each rung sells only once ${rocLen}-day momentum has turned weak.` : "") + (typeof config.sliceAboveLastBuyPct === "number" ? " A partial slice is never taken below the last buy price (no-loss ladder)." : "") + ` Rungs reached so far in this hold: ${Math.min(state.lthTierLevel ?? 0, lTiers.length)} of ${lTiers.length}.`,
      status: st, distance_pct: nextLvl != null && applies ? dist(nextLvl, px) : null, params,
      status_note: st === "deferred" ? `above the rung but held by ${why ?? (!gateOk ? "momentum" : !sliceGainOk ? "no-loss rule (below last buy)" : "cooldown")}` : st === "n/a" ? (inMarket ? "all rungs already taken in this hold" : "scale-out — not evaluated while in cash") : "",
    });

    // ── R16 — dip re-buy ────────────────────────────────────────────────────
    if (typeof config.dipRebuyPct === "number" || typeof config.dipRebuyAtCbRatio === "number") {
      const scaled = typeof state.scaledAlloc === "number" && state.scaledAlloc < 1;
      const budgetOk = config.dipRebuyMax == null || (state.dipRebuys ?? 0) < config.dipRebuyMax;
      const applies = inMarket && scaled;
      const peak = state.postSellPeak ?? 0;
      const dd = peak > 0 ? px / peak - 1 : 0;
      const dipLvl = typeof config.dipRebuyPct === "number" && peak > 0 ? peak * (1 - config.dipRebuyPct) : null;
      const cbLvl = typeof config.dipRebuyAtCbRatio === "number" ? cb * config.dipRebuyAtCbRatio : null;
      const byDip = dipLvl != null && px <= dipLvl;
      const byCb = cbLvl != null && px <= cbLvl;
      const nearest = [dipLvl, cbLvl].filter((v): v is number => v != null).sort((a, b) => b - a)[0] ?? null;
      const st: RuleStatus = !applies ? "n/a" : fired("R16") ? "fired" : ((byDip || byCb) && !budgetOk) ? "deferred" : "watch";
      const params: RuleParam[] = [];
      if (dipLvl != null) params.push({ key: "dipRebuyPct", label: "Pull-back from post-slice peak", gate: false, threshold: `≤ −${Math.round(config.dipRebuyPct! * 100)}% (${usd(dipLvl)})`, live: `${spct(dd)} (peak ${usd(peak)})`, distance_pct: dist(dipLvl, px), met: byDip, level_usd: dipLvl });
      if (cbLvl != null) params.push({ key: "dipRebuyAtCbRatio", label: "Price vs STH cost basis", gate: false, threshold: `≤ ${pct(config.dipRebuyAtCbRatio!)} of STH CB (${usd(cbLvl)})`, live: `${pct(ratio)} (${usd(px)})`, distance_pct: dist(cbLvl, px), met: byCb, level_usd: cbLvl });
      if (config.dipRebuyMax != null) params.push({ key: "dipRebuyMax", label: "Re-buys used this hold", gate: true, threshold: `< ${config.dipRebuyMax}`, live: `${state.dipRebuys ?? 0}`, distance_pct: null, met: budgetOk });
      card({
        id: "R16", name: "Dip re-buy", kind: "scale",
        description: `After a partial scale-out (currently ${scaled ? Math.round((state.scaledAlloc ?? 1) * 100) + "% BTC" : "not scaled"}), go back to 100% BTC when price ${dipLvl != null ? `pulls back ${Math.round(config.dipRebuyPct! * 100)}% from its post-slice peak` : ""}${dipLvl != null && cbLvl != null ? " or " : ""}${cbLvl != null ? `falls to ${pct(config.dipRebuyAtCbRatio!)} of the STH cost basis` : ""}` + (config.dipRebuyMax != null ? ` (max ${config.dipRebuyMax} per hold).` : "."),
        status: st, distance_pct: applies && nearest != null ? dist(nearest, px) : null, params,
        status_note: st === "n/a" ? (inMarket ? "only applies after a partial scale-out" : "not evaluated while in cash") : st === "deferred" ? "trigger met but the re-buy budget for this hold is used" : "",
      });
    }
  }

  // ── Shared gates as their own cards (so the admin sees the live momentum / hold-lock) ──
  if (config.momoEnabled) {
    card({
      id: "G-momo", name: "Momentum gate", kind: "gate",
      description: `Sells (R2, R3${config.lthSellMomoGate ? ", R15 rungs" : ""}) are deferred while the ${rocLen}-day rate of change is above ${spct(config.momoThreshold)} — the strategy does not sell into strength.`,
      status: inMarket ? (momoOk ? "watch" : "deferred") : "n/a", distance_pct: null,
      params: [momoGateParam()],
      status_note: inMarket ? (momoOk ? "momentum is weak — sells are allowed" : "momentum is positive — any sell trigger would be deferred") : "only relevant while in the market",
    });
  }
  if (minHold > 0) {
    card({
      id: "G-hold", name: "Minimum hold", kind: "gate",
      description: `No exit rule (R2, R3, R12) may fire during the first ${minHold} days of a position.`,
      status: inMarket ? (holdLocked ? "deferred" : "watch") : "n/a", distance_pct: null,
      params: [minHoldParam()],
      status_note: inMarket ? (holdLocked ? `exits locked for ${minHold - holdDays} more day(s)` : "lock expired — exits allowed") : "only relevant while in the market",
    });
  }

  return {
    version: 1,
    close_date: inp.close_date,
    position,
    held_alloc: inp.held_alloc,
    target_alloc: signal.inMarket ? signal.targetAlloc : 0,
    signal_rule: signal.rule,
    inputs: {
      px, cb, ratio, roc, roc_len: rocLen,
      roc_cap: rocCapLen ? rocCap : null, roc_cap_len: rocCapLen,
      roc_zero: rocFlip(rocLen, 0, "≥"), roc_cap_zero: rocCapLen ? rocFlip(rocCapLen, 0, "≥") : null,
      cb_slope: cbSlope, cb_slope_days: config.cbSlopeDays ? Math.trunc(config.cbSlopeDays) : null,
      hold_days: holdDays, peak_px: state.peakPx ?? null, last_buy_px: state.lastBuyPx ?? null, last_exit_px: state.lastExitPx ?? null,
      scaled_alloc: typeof state.scaledAlloc === "number" ? state.scaledAlloc : null, post_sell_peak: state.postSellPeak ?? null,
      dip_rebuys: state.dipRebuys ?? 0, lth_tier_level: state.lthTierLevel ?? 0,
      reentry_armed: !!state.reentryArmed, dist_latch: !!state.distLatch,
      bands,
    },
    rules,
  };
}
