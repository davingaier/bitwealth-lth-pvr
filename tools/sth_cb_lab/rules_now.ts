// tools/sth_cb_lab/rules_now.ts — print the live "rules & distances" snapshot for a configuration at the latest close.
//   deno run -A tools/sth_cb_lab/rules_now.ts --series close --extras-file tools/sth_cb_lab/data/_v22.json
import { loadSeries, labArgsFrom, parseArgs, simParams } from "./lab_core.ts";
import { simulateSthCb } from "../../supabase/functions/_shared/sth_cb_simulator.ts";
import { buildRulesSnapshot } from "../../supabase/functions/_shared/sth_cb_rules_panel.ts";

const a = parseArgs(Deno.args);
if (typeof a["extras-file"] === "string") a.extras = await Deno.readTextFile(String(a["extras-file"]));
const series = await loadSeries();
const lab = labArgsFrom(a, series.to);
const sim = simulateSthCb(series.rows, simParams(lab), { ledger: false, daily: false });
const snap = buildRulesSnapshot(lab.config, sim.final.state, sim.final.signal, sim.final);
if (a.json) { console.log(JSON.stringify(snap, null, 2)); Deno.exit(0); }
console.log(`${snap.close_date} · position ${snap.position} · held ${Math.round(snap.held_alloc * 100)}% → target ${Math.round(snap.target_alloc * 100)}% · signal "${snap.signal_rule}"`);
console.log(`px ${snap.inputs.px} · CB ${snap.inputs.cb.toFixed(0)} · ratio ${(snap.inputs.ratio * 100).toFixed(1)}% · ROC(${snap.inputs.roc_len}) ${(snap.inputs.roc * 100).toFixed(2)}% · ROC(${snap.inputs.roc_cap_len}) ${((snap.inputs.roc_cap ?? 0) * 100).toFixed(2)}% · CB slope ${((snap.inputs.cb_slope ?? 0) * 100).toFixed(2)}%`);
for (const r of snap.rules) {
  const d = r.distance_pct == null ? "" : ` · ${(r.distance_pct * 100).toFixed(1)}% away`;
  console.log(`\n[${r.id}] ${r.name}  (${r.kind}) — ${r.status.toUpperCase()}${d}${r.status_note ? " — " + r.status_note : ""}`);
  console.log(`    ${r.description}`);
  for (const p of r.params) {
    console.log(`    ${p.gate ? "gate " : "trig "} ${p.label}: ${p.threshold}  | live ${p.live}  | ${p.met == null ? "?" : p.met ? "MET" : "not met"}${p.distance_pct == null ? "" : ` (${(p.distance_pct * 100).toFixed(1)}%)`}`);
    if (p.roc_flip) console.log(`           ↳ next close ${p.roc_flip.dir} $${Math.round(p.roc_flip.next_close_usd).toLocaleString("en-US")} (vs ${p.roc_flip.ref_date} close $${Math.round(p.roc_flip.ref_px).toLocaleString("en-US")}) — ${p.roc_flip.met_if_flat ? "met if price holds" : `needs ${((p.roc_flip.distance_pct ?? 0) * 100).toFixed(1)}%`}`);
  }
}
