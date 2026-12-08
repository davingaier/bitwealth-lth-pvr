// _shared/usdpc_price.ts
// Daily USDPC valuation price (2026-12-08).
//
// USDPC/USDT on VALR trades rarely and in a wide ladder, so the last trade is a noisy number: 11 of 193 daily prints
// moved more than 0.5 % from the day before, up to 2 %, and on 2026-12-08 our own conversions printed 1.1855 an hour
// before the daily snapshot — every USDPC holder's NAV dropped 1.1 % on paper and came back the next day.
//
//   usdpcObservation — today's single observation: the bid/ask mid when the quote is two-sided and tight (what the
//                      market is quoting now), otherwise the last trade.
//   usdpcValuation   — the price NAV uses: the median of the last `n` daily observations. One or two stray prints
//                      cannot move it; a real, lasting move comes through within about half the window.

import { medianOf } from "./usdpc_allocation.ts";

export interface UsdpcQuote { bid: number; ask: number; last: number }
export interface UsdpcObservation { price: number; basis: "mid" | "last" }

export function usdpcObservation(q: UsdpcQuote, maxSpread = 0.02): UsdpcObservation | null {
  const bid = Number(q.bid), ask = Number(q.ask), last = Number(q.last);
  if (bid > 0 && ask > bid) {
    const mid = (bid + ask) / 2;
    if ((ask - bid) / mid <= maxSpread) return { price: +mid.toFixed(8), basis: "mid" };
  }
  if (last > 0) return { price: last, basis: "last" };
  return null;
}

/** `observations` newest first (today's included). */
export function usdpcValuation(observations: number[], n = 7): number | null {
  const med = medianOf(observations.slice(0, n));
  return med == null ? null : +med.toFixed(8);
}
