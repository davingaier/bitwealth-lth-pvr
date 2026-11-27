// tools/sth_cb_lab/_arm_grid.ts — one-off: score candidate configs (file) on NAV, ×HODL, DD, trades, WF, and per start year.
import { simulateSthCb } from "../../supabase/functions/_shared/sth_cb_simulator.ts";
import { annualFolds, evaluate, labArgsFrom, loadSeries, parseArgs, simParams } from "./lab_core.ts";
const args = parseArgs(Deno.args);
const series = await loadSeries();
const cands = JSON.parse(await Deno.readTextFile(String(args.file))) as Array<{ label: string; config: Record<string, unknown> }>;
const lab0 = labArgsFrom(args, series.to);
const rows = series.rows.filter((r) => r.close_date <= lab0.end);
const starts = ["2017-01-01", "2018-01-01", "2019-01-01", "2020-01-01", "2021-01-01", "2022-01-01", "2023-01-01", "2024-01-01"];
const fmt = (n: number) => n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : `$${Math.round(n / 1e3)}k`;
console.log("label".padEnd(20) + "NAV 2017→".padStart(10) + "×HODL".padStart(8) + "DD".padStart(7) + "trades".padStart(7) + "WF".padStart(6) + "  ×HODL by start: " + starts.map((s) => s.slice(2, 4)).join("    "));
for (const c of cands) {
  const lab = { ...lab0, config: { ...lab0.config, ...c.config } as typeof lab0.config };
  const s = simulateSthCb(rows, simParams(lab), { ledger: false, daily: false }).summary.sth_cb;
  const wf = evaluate(rows, lab, lab.config, annualFolds(lab.start, lab.end));
  const byStart = starts.map((st) => {
    const l2 = { ...lab, start: st };
    const r = simulateSthCb(rows, simParams(l2), { ledger: false, daily: false }).summary.sth_cb;
    return r.nav_vs_hodl.toFixed(1).padStart(6);
  });
  console.log(c.label.padEnd(20) + fmt(s.final_nav_usd).padStart(10) + s.nav_vs_hodl.toFixed(1).padStart(8) + `${(s.max_drawdown * 100).toFixed(0)}%`.padStart(7) + String(s.trades).padStart(7) + `${wf.folds_beating_hodl}/${wf.folds.length}`.padStart(6) + "  " + byStart.join(""));
}
