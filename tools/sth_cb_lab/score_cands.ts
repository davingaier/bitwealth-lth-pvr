// tools/sth_cb_lab/score_cands.ts
// Score a list of candidate configs against the first one (the baseline) the way an entry-rule change must be judged:
// headline, walk-forward, EVERY start year, and the 2015–19 / 2020→ split — never final NAV alone.
//
//   deno run -A tools/sth_cb_lab/score_cands.ts --series close --file data/cands.json [--start 2017-01-01 --upfront 1000 --monthly 0] [--next-day]
//
// cands.json: [{ "label": "...", "config": { ...FULL config... } }, ...]   (first entry = baseline)
// Follow up the interesting ones with episodes.ts --file … --pick i,j (per-episode entry dates/prices).

import { simulateSthCb } from "../../supabase/functions/_shared/sth_cb_simulator.ts";
import { SthCbConfig } from "../../supabase/functions/_shared/sth_cb_strategy_logic.ts";
import { annualFolds, evaluate, labArgsFrom, loadSeries, parseArgs, simParams } from "./lab_core.ts";

const args = parseArgs(Deno.args);
const series = await loadSeries();
const cands = JSON.parse(await Deno.readTextFile(String(args.file))) as Array<{ label: string; config: Record<string, unknown> }>;
const base = labArgsFrom({ start: "2017-01-01", upfront: "1000", monthly: "0", ...args }, series.to);
const rows = series.rows.filter((r) => r.close_date <= base.end);
const startYears = String(args.years ?? "2015,2016,2017,2018,2019,2020,2021,2022,2023,2024").split(",").map(Number);
const splitAt = String(args.split ?? "2020-01-01");

type Row = { label: string; nav: number; x: number; cagr: number; dd: number; trades: number; wf: string; rules: string; byYear: number[]; train: number; test: number };
const out: Row[] = [];
for (const c of cands) {
  // config is taken verbatim (no DEFAULT merge beyond what labArgsFrom does) so removed keys stay removed
  const lab = { ...base, config: { ...base.config, ...c.config } as SthCbConfig };
  for (const k of Object.keys(lab.config)) if ((c.config as Record<string, unknown>)[k] === null) delete (lab.config as unknown as Record<string, unknown>)[k];
  const sim = simulateSthCb(rows, simParams(lab), { ledger: false, daily: true });
  const m = sim.summary.sth_cb;
  const ev = evaluate(rows, lab, lab.config, annualFolds(lab.start, lab.end));
  const capBuys = sim.results.filter((r) => r.action === "BUY" && /Capitulation/.test(r.rule));
  const tally: Record<string, number> = {};
  for (const b of capBuys) { const k = b.rule.split(" ")[0]; tally[k] = (tally[k] ?? 0) + 1; }
  const xFor = (start: string, end = lab.end) =>
    simulateSthCb(rows.filter((r) => r.close_date <= end), { ...simParams(lab), startDate: start, endDate: end }, { ledger: false, daily: false }).summary.sth_cb;
  out.push({
    label: c.label, nav: m.final_nav_usd, x: m.nav_vs_hodl, cagr: m.final_cagr_percent, dd: m.max_drawdown, trades: m.trades,
    wf: `${ev.folds_beating_hodl}/${ev.folds!.length}`,
    rules: Object.entries(tally).map(([k, v]) => `${k}×${v}`).join(" "),
    byYear: startYears.map((y) => xFor(y === 2015 ? "2015-01-04" : `${y}-01-01`).final_nav_usd),
    train: xFor("2015-01-04", new Date(new Date(splitAt).getTime() - 86400000).toISOString().slice(0, 10)).nav_vs_hodl,
    test: xFor(splitAt).nav_vs_hodl,
  });
}

const b = out[0];
const pct = (v: number, ref: number) => { const d = (v / ref - 1) * 100; return (d >= 0 ? "+" : "") + d.toFixed(Math.abs(d) >= 100 ? 0 : 1) + "%"; };
const W = Math.max(...out.map((r) => r.label.length)) + 2;
console.log(`\n${base.start} → ${base.end} · $${base.upfront} + $${base.monthly}/mo · ${base.sameDay ? "signal-close" : "next-day"} fills · fees=${base.fees} · Δ vs "${b.label}"\n`);
console.log(`${"candidate".padEnd(W)}${"NAV".padStart(12)}${"ΔNAV".padStart(8)}${"×HODL".padStart(8)}${"CAGR".padStart(7)}${"DD".padStart(6)}${"trd".padStart(5)}${"WF".padStart(6)}  ${`train<${splitAt.slice(0, 4)}`.padStart(10)}${`test≥${splitAt.slice(0, 4)}`.padStart(10)}  cap buys`);
for (const r of out) {
  console.log(`${r.label.padEnd(W)}${("$" + Math.round(r.nav).toLocaleString("en-US")).padStart(12)}${(r === b ? "" : pct(r.nav, b.nav)).padStart(8)}${(r.x.toFixed(1) + "×").padStart(8)}${(r.cagr.toFixed(0) + "%").padStart(7)}${((r.dd * 100).toFixed(0) + "%").padStart(6)}${String(r.trades).padStart(5)}${r.wf.padStart(6)}  ${(r.train.toFixed(2) + "×").padStart(10)}${(r.test.toFixed(2) + "×").padStart(10)}  ${r.rules}`);
}
console.log(`\nFinal NAV by START YEAR, Δ vs baseline (a real improvement is ≥ 0 in every column):\n`);
console.log(`${"candidate".padEnd(W)}${startYears.map((y) => String(y).padStart(8)).join("")}${"worse".padStart(7)}`);
for (const r of out) {
  if (r === b) { console.log(`${r.label.padEnd(W)}${r.byYear.map((v) => (v >= 1e6 ? "$" + (v / 1e6).toFixed(2) + "M" : "$" + Math.round(v / 1e3) + "k").padStart(8)).join("")}`); continue; }
  const worse = r.byYear.filter((v, i) => v < b.byYear[i] * 0.999).length;
  console.log(`${r.label.padEnd(W)}${r.byYear.map((v, i) => pct(v, b.byYear[i]).padStart(8)).join("")}${String(worse).padStart(7)}`);
}
console.log("");
