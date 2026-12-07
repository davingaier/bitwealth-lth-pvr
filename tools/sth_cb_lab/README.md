# STH_CB Lab — a plain-language guide

This folder is a **test bench for the STH Cost Basis strategy that runs on your own PC**.

It exists because trying ideas through the Admin UI is slow (each back-test is a round trip to the
database, ~30 seconds) and every new idea would otherwise need new database columns. The lab runs the
**exact same strategy code and accounting** that the Admin UI back-tester uses, but in memory — one
full 2015 → today simulation takes about 15 milliseconds, so you can try thousands of variations in a
minute and only send the winners to the Admin UI for the charts.

> **Golden rule:** results from different date ranges or contribution amounts cannot be compared by
> final NAV. $10 000 + $500/month from 2015 will always produce a vastly bigger dollar number than
> $500 + $100/month from 2020, whatever the strategy. Compare **NAV ÷ HODL**, **CAGR**, **max
> drawdown** — and always use the same window when checking a lab result in the Admin UI.

---

> ### ⚠️ 2026-11-06 — price basis changed to UTC closes; every figure below this line is on the OLD (averaged) basis
> Research Bitcoin's `price/price` at `d1` is a **daily average** (≈ Binance VWAP), not a close. All multiples quoted in
> this README up to Part 3 (52.7×, 439 825 %, 48.3×, 45.6×, …) were computed on that smoothed series. On Binance UTC
> closes the same v2.2 rules give **$2 312 985 · 30.5× HODL · 73 trades · DD 40 % · WF 7/10** ($1k lump 2017→2026-11-05),
> and a 20 000-config re-fit of the full design space cannot beat that — the smoothing was ~40 % of the published edge.
> Production, the trackers, the fact sheets, the one-pager and the website now all run on closes.
> Tools: `fetch_closes.ts` → `data/series_close.json`; add `--series close` (or `SERIES=close`) to any script;
> `compare_price_source.ts` prints avg-vs-close for a config; `review_diff.ts` diffs published vs staged generator output
> (`STHCB_OUT_DIR=…/_review_close/`). Historical rows below are kept as a record of the research path, not as current results.
## What is in this folder

| File | What it is | Do you run it? |
|---|---|---|
| `fetch.ts` | Downloads the daily BTC price, STH cost basis and LTH PVR bands from your database and saves them to `data/series.json` | Yes — once, and again whenever you want fresher data |
| `run.ts` | Simulates **one** strategy configuration and prints a full report with every trade | Yes |
| `optimize.ts` | Simulates **thousands** of configurations in parallel on all your CPU cores and ranks them | Yes |
| `ladder_optimize.ts` | Searches the v2 scale-out ladder itself — which LTH PVR bands to sell at and how much (1-dp sizes) | Yes, when tuning the ladder |
| `score_cands.ts` | Scores a list of candidate configs (`--file cands.json`, first = baseline): headline, walk-forward, **every start year**, 2015–19 vs 2020→ split, capitulation-buy tally | Yes — whenever an entry/exit rule idea is being judged |
| `episodes.ts` | Per-episode capitulation entries (date, price, % of CB) for the same candidates file (`--pick 0,1`) | Yes, together with `score_cands.ts` |
| `ideas.ts` | The lists of parameter values the optimizer tries for each refinement idea | Only edit if you want to change the ranges being tested |
| `lab_core.ts` | Shared plumbing: reading `.env`, loading the cached data, scoring, CSV output | No |
| `pool.ts` | The CPU-core worker pool shared by both optimizers | No |
| `worker.ts` | The background process the optimizer spawns per CPU core | No |
| `data/` | The cached series (git-ignored) | — |
| `results/` | One CSV per optimizer run with every configuration tried (git-ignored) | Open in Excel |

The strategy itself lives in the shared code the Admin UI also uses:

- `supabase/functions/_shared/sth_cb_strategy_logic.ts` — the **rules** (when to buy / sell)
- `supabase/functions/_shared/sth_cb_simulator.ts` — the **accounting** (contributions, fees, USDPC yield, benchmarks)

Because both the lab and the Admin UI call these two files, a configuration gives identical numbers in
both places (checked to the last cent).

---

## Prerequisites

- **Deno** (already installed on this machine — `deno --version` to check).
- The repo-root `.env` file with `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `ORG_ID` (used only by
  `fetch.ts` to download the data).

All commands below are run from the repository root in PowerShell. `-A` just means "allow the script
to read files and use the network".

---

## Step 1 — Download the data (once)

```powershell
deno run -A tools/sth_cb_lab/fetch.ts
```

What it does: pulls ~5 800 daily rows (2011 → yesterday) of BTC price + STH cost basis, plus the LTH
PVR +σ band prices (needed only for refinement idea 4), and writes `data/series.json`.
Run it again any time you want the latest day included. Nothing else talks to the database.

---

## Step 2 — Test one configuration: `run.ts`

```powershell
deno run -A tools/sth_cb_lab/run.ts
```

With no options this simulates the **default strategy** (70 % capitulation buy, exit at the cost basis,
105 % trend entry, 95 % trend exit, momentum gate ROC-5 ≤ 0 %) from **2015-01-04 to the latest date**
with **$10 000 upfront + $500 per month**, signal-close fills (see "Fill convention" below), and the full BitWealth fee stack.


### Fill convention (changed 2026-11-22)

Signals are evaluated on the daily UTC close. Since 2026-11-22 the simulator, the tracker, both back-testers and every
lab script fill **at that same close** (`executionLag = 0`). Live orders go out at ~03:30 UTC the next morning, i.e.
~3.5 h after the signal close, so the signal close is the closest daily-bar proxy (2026-11-13 trend exit: live fill
$71,103 vs signal close $71,460 vs the old next-day close $68,314). The previous convention (fill at the D+1 close,
`--next-day`) lagged live execution by ~24 h; it never looked ahead, and the trade list is identical under both — only
fill prices differ (v2.2 2017→2026-11-21: 57.8× → 64.5× HODL). Any figure quoted from before 2026-11-22 is on the
next-day convention. Refresh order: `fetch.ts` **then** `fetch_closes.ts` (the close series is built on the base file).
### Options

| Option | Meaning | Default |
|---|---|---|
| `--start 2020-01-01` | First trading day | `2015-01-04` |
| `--end 2024-12-31` | Last trading day | latest date in the cache |
| `--upfront 1000` | Lump sum invested on day 1 (USDT) | `10000` |
| `--monthly 100` | Contribution on the first trading day of every month | `500` |
| `--next-day` | Fill at the *next* day's close instead of the signal close (the pre-2026-11-22 convention; ~24 h lag — kept for comparison). `--same-day` is accepted and is now the default | signal-close (same-day) |
| `--fees exchange_only` | Only VALR exchange fees, no BitWealth management/performance fees, no USDPC. Use this to compare like-for-like with ChartInspect's numbers | `full` |
| `--trade-bps 10` | Exchange fee on each BTC buy/sell in basis points (ChartInspect uses `fee 0.001` = 10 bps) | `8` (VALR) |
| `--contrib-bps 0` | Fee on each contribution in basis points (ZAR→USDT). ChartInspect has none | `18` (VALR) |
| `--config '{...}'` | Override the **base** strategy settings (see table of keys below) | — |
| `--extras '{...}'` | Switch on **refinement** flags (see table of keys below). `--config` and `--extras` are interchangeable; both are just merged over the defaults | — |
| `--walk-forward` | Also print a per-calendar-year table (explained in Step 4) | off |
| `--json` | Print the raw summary as JSON instead of the report (for scripts) | off |

Example — test idea 1 on a recent window with ChartInspect-style fills:

```powershell
deno run -A tools/sth_cb_lab/run.ts --start 2020-01-01 --upfront 500 --monthly 100 --same-day --extras '{"trendExitRatio":0.97,"trendExitConfirmDays":2}'
```

### Reading the report

```
Final NAV              $32,740,433   (HODL $24,029,095, Std DCA $6,333,369)
NAV ÷ HODL             1.363×
NAV ÷ Std DCA          5.170×
ROI / CAGR             40320% / 66.24%
Max drawdown           -52.0%
Calmar / Sharpe        1.27 / 1.56
Trades                 29 round-trips · 74.09% time in market
Fees                   mgmt/platform $1,104,181 · perf $3,750,088 · USDPC conv $223,801 · exch 4.2155 BTC
```

| Line | What it means |
|---|---|
| **Final NAV** | Portfolio value on the last day, after all fees. In brackets: the two benchmarks over the same window with the same contributions — **HODL** (buy everything on day 1 and never sell) and **Std DCA** (buy every contribution the day it arrives, never sell) |
| **NAV ÷ HODL** | The strategy's value divided by the HODL value. `1.36×` = 36 % better than just holding. **Below 1.0 means you would have been better off doing nothing.** This is the default ranking metric |
| **NAV ÷ Std DCA** | Same comparison against plain DCA |
| **ROI / CAGR** | Total return on gross contributions, and the equivalent compound annual growth rate |
| **Max drawdown** | The worst peak-to-trough fall in portfolio value (measured on a unit-value basis so new contributions don't disguise it). `-52 %` means at the worst point the portfolio was worth half its earlier peak |
| **Calmar** | CAGR ÷ max drawdown. Rewards smooth growth; higher is better |
| **Sharpe** | Average daily return ÷ its volatility, annualised. Higher = steadier |
| **Trades** | Number of all-in / all-out switches, and the share of days the portfolio held BTC |
| **Fees** | Total BitWealth management (or platform) fees, performance fees, USDPC conversion fees and VALR exchange fees over the whole run |

Below that is the **fill trail** — every trade: date, buy/sell, which rule fired, price, STH cost
basis, the price-to-cost-basis ratio, the momentum reading, the target BTC allocation and the NAV
after the trade. Read it to sanity-check that the rules did what you expect.

---

## Step 3 — Search for better settings: `optimize.ts`

```powershell
deno run -A tools/sth_cb_lab/optimize.ts --idea 1
```

This takes a **grid** (a list of candidate values for a few parameters), builds every combination,
simulates each one across all your CPU cores, ranks them and prints the top table. Every single
combination is also saved to `results/<timestamp>_<idea>_<objective>.csv`.

### Which `--idea` to pass

| `--idea` | What it sweeps | Combinations |
|---|---|---|
| `base` | The four price thresholds and the momentum gate of the original strategy | 3 840 |
| `1` | Anti-whipsaw: confirmation days and a slower momentum look-back on exits | 100 |
| `2` | Scale in / scale out: tiered buys at 70 %/60 %… and tiered sells at 150 %/200 %… | 25 |
| `3` | Only sell on the −5 % trend exit when the STH cost basis itself has stopped rising | 20 |
| `4` | Hybrid: sell at an LTH PVR +σ band instead of (or as well as) the −5 % exit | 16 |
| `5` | Re-entry ladder: after a −5 % exit, buy back at ~100 % instead of waiting for 105 % | 60 |
| `7`–`12` | σ-adaptive thresholds, momentum re-entry, minimum hold, LTH macro filter, capitulation confirmation, trailing stop | small |
| `hybrid` | The LTH-distribution neighbourhood that won the lump-sum campaign (20 knobs incl. ideas 13/14) | sampled |
| `fine` | Tight steps around the current winner — use with `--base '{winner}'` | sampled |
| `v2` | Ideas 15/16: scale-out ladders at the LTH PVR upper bands, momentum gate, dip re-buy — use with `--base '{hybrid v1}'` | sampled |
| `v2fine` | Tight steps around the v2 winner incl. `scaleCooldownDays` — use with `--base '{hybrid v2}'` | sampled |
| `v2knobs` | Everything in `v2fine` **except** the ladder (the ladder in `--base` is kept) — pair with `ladder_optimize.ts` | sampled |
| `v3` | The three exit/gate ideas from the 2026-11-03 trade audit (all rejected — kept for reference) | 375 |
| `all` | Every parameter from every idea at once — random sampling only | sampled |

Add `--climb K --passes N` to hill-climb from the top K after sampling (coordinate descent over each knob's
value list); with `--walk-forward`, `--wf-top M` controls how many finalists get the per-year scoring.

You can also pass your own grid instead of an idea:

```powershell
deno run -A tools/sth_cb_lab/optimize.ts --grid '{"trendExitRatio":[0.90,0.93,0.95],"momoLength":[3,5,8]}'
```

### Other options

| Option | Meaning | Default |
|---|---|---|
| `--objective X` | Which metric to rank by. One of `nav_vs_hodl`, `calmar`, `cagr`, `sharpe`, `final_nav`, `nav_vs_std_dca`. All metrics are always calculated and saved; this only decides the order | `nav_vs_hodl` |
| `--walk-forward` | Also score every calendar year separately and rank by *how many years beat HODL* first (see Step 4). Roughly 12× slower | off |
| `--mode grid` / `--mode random` | Try every combination, or a random sample of them | `auto` (random when the grid is bigger than `--samples`) |
| `--samples N` | How many random combinations to try | `2000` |
| `--base '{...}'` | Start every combination from this config instead of the defaults — use it to lock in a winner from a previous idea before testing the next one | defaults |
| `--top N` | How many rows to print | `20` |
| `--workers N` | How many CPU cores to use | all |
| `--start --end --upfront --monthly --fees --next-day` | Same meaning as in `run.ts` | same defaults |

Speed: ~65 configurations per second without walk-forward (≈ 240 000 per hour).

### Reading the top table

```
  #   nav_vs_hodl  NAV÷HODL  CAGR     MaxDD    Calmar Trades InMkt  WF    config
   1  1.397           1.40×    66.6%    -52%    1.28     25   74%  6/12  trendExitRatio=0.97 trendExitConfirmDays=2
```

| Column | Meaning |
|---|---|
| `#` | Rank |
| first metric column | The value of the `--objective` you chose |
| `NAV÷HODL`, `CAGR`, `MaxDD`, `Calmar` | As in the `run.ts` report |
| `Trades`, `InMkt` | Number of switches and % of days holding BTC |
| `WF` | Only with `--walk-forward`: calendar years in which the strategy beat HODL, out of the total |
| `config` | **Only the settings that differ from the defaults.** `(defaults)` = the unchanged base strategy |

The **Baseline** line under the table shows the default strategy's figures on the same window, so you
can see whether a "winner" is actually an improvement.

### The CSV

Each row is one configuration: `score`, `folds_beating_hodl`, `final_nav`, `nav_vs_hodl`,
`nav_vs_std_dca`, `cagr_pct`, `max_dd_pct`, `calmar`, `sharpe`, `trades`, `pct_in_market`,
`diff` (the human-readable settings that differ from default) and `config` (the complete JSON — this
is what you paste into the Admin UI).

---

## Step 4 — Guard against over-fitting: `--walk-forward`

With 150 million combinations it is easy to find settings that look spectacular purely because they
happened to fit the past — and will not repeat. Walk-forward is the sanity check.

With `--walk-forward`, each configuration is additionally simulated **one calendar year at a time**
(2015, 2016, … 2026), each year starting with the latch state the strategy would really have had on
1 January. For each year the lab asks "did it beat HODL *this* year?". The optimizer then ranks by the
**number of winning years first**, and only then by your objective.

How to read it: a configuration with `NAV÷HODL 2.98×` overall but `WF 5/12` made nearly all of its
gain in a handful of years and lost to HODL in seven. One with `1.4×` and `9/12` is less flashy but far
more likely to keep working. Prefer breadth over a big headline number.

Related: `--same-day` reproduces ChartInspect's fill assumption. Use it to check that your numbers
line up with theirs; the default signal-close fill is also the closest proxy for what the live
pipeline can execute.

### Reproducing ChartInspect's headline (and why it won't match exactly)

ChartInspect's script is a **single $1 000 lump sum from 2017-01-01, 0.1 % fee, no momentum gate,
same-day fills, no management/performance fees**. The equivalent lab command is:

```powershell
deno run -A tools/sth_cb_lab/run.ts --start 2017-01-01 --upfront 1000 --monthly 0 --fees exchange_only --trade-bps 10 --contrib-bps 0 --config '{"momoEnabled":false}'
```

This gives ≈ 80 000 % ROI (≈ 9.6× HODL) against their 172 988 % (≈ 22× HODL). The remaining gap is the
**cost-basis data itself**: their `onchain.sth-cost-basis` metric is a different provider's calculation
from Research Bitcoin's `realized_price_sth`, and an all-in/all-out strategy is extremely sensitive to
exactly where that line sits. Shifting our cost basis by just ±3 % moves the ROI between 29 000 % and
79 000 %; +10 % takes it below HODL. Treat any single headline number — theirs or ours — with that in mind,
and use `--walk-forward` to judge robustness instead.

---

## Step 5 — Promote a result to the Admin UI

At the end of every optimizer run you get:

```
To reproduce #1 in the Admin UI, paste this into "Advanced (extras JSON)":
  {"trendExitRatio":0.97,"trendExitConfirmDays":2}
and set the SAME window and contributions: Start 2015-01-04, End 2026-10-23, Upfront $10000, Monthly $500, same-day (signal-close) fill.
```

1. Admin UI → **Strategy Back-Testing** → Strategy = **STH Cost Basis**.
2. Set Start / End / Upfront / Monthly **to the values shown** (or expect a different NAV).
3. Either pick a **Rule preset** (*Hybrid v1* / *ChartInspect original*) and edit the labelled fields, or paste the
   JSON into **Advanced (extras JSON)** and click **Run back-test**.

Every hybrid rule has its own field; blank / "Off" disables it. The JSON box is only needed for keys without a
field (`exitRocLength`, multi-tier `capBuyTiers` / `sellTiers`, σ-mode thresholds) and is merged last, so it
overrides any field. Unknown keys (typos) make the run fail with the allowed list; the run's stored summary
carries `effective_config` — the exact configuration that ran.
You can also copy the full `config` cell from the CSV; it is the same thing with every key spelled out.

---

## All configuration keys

Ratios are **price ÷ STH cost basis** (so `0.70` = price at 70 % of the cost basis).

### Base strategy

| Key | Default | Meaning |
|---|---|---|
| `capBuyRatio` | `0.70` | Rule 1 — buy everything when price falls to this ratio (capitulation) |
| `capExitRatio` | `1.00` | Rule 2 — sell everything bought under rule 1 when price recovers to this ratio |
| `trendEnterRatio` | `1.05` | Rule 3 — buy everything when price rises to this ratio (trend) |
| `trendExitRatio` | `0.95` | Rule 3 exit — sell the trend position when price falls to this ratio |
| `momoEnabled` | `true` | Master switch for the momentum gate on sells |
| `momoLength` | `5` | Momentum = % price change over this many days (ROC) |
| `momoThreshold` | `0` | A sell is allowed only once momentum ≤ this (0 = price no longer rising) |
| `momoOnCapExit` | `true` | Apply the gate to the rule-2 sell |
| `momoOnTrendExit` | `true` | Apply the gate to the rule-3 exit sell |

### Refinement ideas (all off unless set)

| Idea | Key | Example | Meaning |
|---|---|---|---|
| 1 | `trendExitConfirmDays` | `3` | The trend exit needs this many **consecutive** closes below `trendExitRatio` before it fires. A close back above the line resets the count |
| 1 | `exitRocLength` | `20` | Use a slower momentum reading (this many days) for the gate on **exits**, while entries keep `momoLength` |
| 2 | `capBuyTiers` | `[{"ratio":0.70,"alloc":0.5},{"ratio":0.60,"alloc":1}]` | Scale **in**: at 70 % hold 50 % BTC, at 60 % go to 100 %. Replaces `capBuyRatio` |
| 2 | `sellTiers` | `[{"ratio":1.5,"alloc":0.66},{"ratio":2.0,"alloc":0}]` | Scale **out** while in market: at 150 % of the cost basis reduce to 66 % BTC, at 200 % sell all (`alloc 0`). Tiers latch — a dip does not re-buy |
| 3 | `cbSlopeDays` | `14` | The trend exit only fires if the STH cost basis has been flat or falling over this many days. A rising cost basis with a −5 % dip is treated as a healthy pullback |
| 4 | `distributeAtSigma` | `2` | Sell everything when price reaches the LTH PVR **+2σ** band (allowed: 0.5, 1, 1.5, 2, 2.5) |
| 4 | `disableTrendExit` | `true` | Switch the −5 % trend exit off entirely (usually paired with `distributeAtSigma` or `sellTiers`) |
| 5 | `trendReentryRatio` | `1.00` | After a trend exit, re-enter at this ratio instead of waiting for `trendEnterRatio`. Not armed after a capitulation exit |
| 7 | `sigmaMode`, `sigmaWindow`, `capBuySigma`, `capExitSigma`, `trendEnterSigma`, `trendExitSigma` | `"ratio_sigma"`, `365`, `-1.5`, `0`, `0.5`, `-0.5` | Express the thresholds in σ of ln(price ÷ CB) (or STH-PVR $ units with `"sth_pvr"`) so they widen in volatile regimes and tighten in calm ones. Any σ key set overrides its ratio twin |
| 8 | `reentryRocThreshold` | `0.05` | After a trend exit, re-enter as soon as ROC ≥ this and price ≥ `trendReentryRatio` (default 1.0) — don't wait for +5 % |
| 9 | `minHoldDays` | `15` | Ignore every exit rule for N days after an entry |
| 10 | `blockEntryAboveSigma` | `2.5` | No trend entries while price is above the LTH PVR +kσ band (macro top filter) |
| 11 | `capBuyRocThreshold` | `0` | A capitulation buy waits until ROC ≥ this (price has stopped falling) |
| 12 | `trailingStopPct` | `0.35` | Exit a trend hold once price is this far below its peak since entry; arms the re-entry ladder |
| 13 | `distReentryClearRatio` | `0.9` | After an LTH +σ distribution, block trend re-entries until price has come back to this ratio of the CB |
| 14 | `capBuyAtLthSigma` | `-0.5` | Also treat price ≤ the LTH PVR band at this σ (0 = mean, −0.5, −1) as a capitulation buy |
| 15 | `lthSellTiers` | `[{"sigma":1,"alloc":0.75},{"sigma":2.5,"alloc":0}]` | **Scale out at the LTH PVR upper bands**: at +1σ hold 75 % BTC … `alloc 0` = sell everything (replaces `distributeAtSigma`). Tiers latch per hold; entering a hold already above a tier does not sell on day one |
| 15 | `lthSellMomoGate` | `true` | Sell a ladder slice only once ROC ≤ `momoThreshold` (momentum has turned) rather than on the first touch of the band. Without it, ladders *lose* to a single all-out |
| 16 | `dipRebuyPct` | `0.10` | After a partial scale-out, go back to 100 % BTC once price has fallen this far from its post-sell peak. Re-arms the ladder for the next leg up |
| 16 | `dipRebuyAtCbRatio` | `1.10` | Alternative re-buy trigger: price back at ≤ this × the STH cost basis |
| 16 | `dipRebuyMax` | `3` | Maximum re-buys per hold (blank = unlimited) |
| v2 | `scaleCooldownDays` | `5` | Minimum days between a partial sell and a re-buy (either direction). Full exits ignore it. Kills next-day flip-flops |
| v2 | `rebalanceDrift` | `0.05` | Opt-in constant-mix: while at a partial allocation, rebalance when the held weight drifts this far from target. Default off — trades only when the target changes |
| v3 | `exitBlockBelowLthSigma` | `-0.5` | Suppress R2 / R3 / R12 exits while price ≤ the LTH PVR band at this σ. **Tested 2026-11-03: −39 % NAV, DD 58 % — do not use** |
| v3 | `exitSkipAboveLowPct`, `exitLowWindow` | `0.10`, `10` | Skip the trend exit when price is ≥ this fraction above the N-day low (V-bottom recovery). **Tested: inert or −2 %** |
| v3 | `lthFirstRungMomoThreshold` | `0` | Separate (lighter) ROC threshold for the first ladder rung only. **Tested: −22 … −52 %** |
| 17 | `capBuyArmDays`, `capBuyArmCeilingRatio` | `5`, `0.77` | Armed capitulation buy: a touch of the level arms R1 for N days; it fires on the first close with ROC ≥ `capBuyRocThreshold` while price ≤ ceiling × CB (default `capExitRatio`). **Tested 2026-11-06: loses at every ceiling (buys the May-2022 bounce)** |
| 18 | `capBuyTouchAlloc` | `0.5` | Split entry: this fraction on the (unconfirmed) touch, the rest once ROC turns. **Tested: halves NAV — path effect via `minHoldDays`** |
| **19** | **`capBuyRocLength`** | **`4`** | The R1 confirmation reads its own ROC length instead of the 2-day `momoLength` (needs `extra.rocCap`, supplied by the simulator). **3–5 beat v2.2 everywhere; 7+ too laggy.** Basis of the v2.3 candidate |

### The optimised "STH_CB hybrid v1" (2026-10-25)

Found by R1→R5 (≈ 61 000 configurations, lump-sum basis, walk-forward-first ranking):

```json
{"capBuyRatio":0.75,"capExitRatio":0.95,"trendEnterRatio":1.12,"trendExitRatio":0.97,"momoLength":2,"momoThreshold":-0.02,
 "distributeAtSigma":2.5,"cbSlopeDays":21,"trailingStopPct":0.35,"reentryRocThreshold":0.1,"minHoldDays":15,
 "blockEntryAboveSigma":2.5,"distReentryClearRatio":0.9,"capBuyAtLthSigma":-0.5,"trendReentryRatio":1.02,
 "capBuyRocThreshold":0,"sellTiers":[{"ratio":2,"alloc":0}]}
```

| Basis ($1 000 lump sum, 2017-01-01 → 2026-10-23) | NAV | ROI | × HODL | Max DD | WF |
|---|---|---|---|---|---|
| **Next-day fills, full BitWealth fees** | **$2 727 839** | **272 684 %** | **32.7×** | 48 % | 7/10 |
| Same-day fills, full fees | $2 301 729 | 230 073 % | 27.6× | 52 % | |
| Exchange fees only (gross) | $5 350 073 | 534 907 % | 64.1× | 49 % | |
| STH cost basis × 0.97 / × 1.03 | $1.38 M / $1.73 M | | 16.5× / 20.7× | | |
| LTH bands × 0.95 / × 1.05 | $1.75 M / $3.04 M | | 20.9× / 36.5× | | |
| Start 2018 / 2019 / 2020 / 2021 / 2022 / 2023 | | | 36.6× / 11.7× / 11.3× / 8.9× / 4.8× / 1.5× | | |
| $10 000 + $500/month | $38.3 M | 55 438 % | 6.7× | | |

Run `deno run -A tools/sth_cb_lab/robustness.ts --extras '{...}'` to regenerate this table for any config.
What the rules do in practice: sold Dec-2017 at $15.2k, re-bought $7.0k; out before COVID at $7.95k, back in
at $5.3k on 2020-03-18; out at $57k (Mar-21) and $61k (Oct-21); back in at $21k and $16.7k (Nov-22, LTH −0.5σ);
out at $109.5k (Oct-25); currently in since $59.9k (Jun-26). 33 trades in 9.8 years.

**Caveats, stated plainly:** the parameters were chosen on this very window (in-sample). Walk-forward 7/10 and
the start-year table are the evidence that it is not pure curve-fit, but 2023 and 2024 both lost to HODL,
and ±6 % on the cost-basis line still cuts the result by two-thirds. Paper-trade before capital.

### The "STH_CB hybrid v2" — scale out into euphoria, re-buy the dip (2026-10-26)

Davin's hypothesis: instead of sitting at 100 % BTC until the +2.5σ all-out, peel off slices as price climbs
through the LTH PVR upper bands and redeploy that USDT after the pull-back. Three rounds (~37 000 configs,
`--idea v2` then `v2fine`) confirmed it — **but only with the momentum gate**; blind ladders at the first band touch
lose to v1.

```json
{"capBuyRatio":0.75,"capExitRatio":0.95,"trendEnterRatio":1.12,"trendExitRatio":0.97,"momoLength":2,"momoThreshold":-0.02,
 "cbSlopeDays":21,"trailingStopPct":0.35,"reentryRocThreshold":0.1,"minHoldDays":15,"blockEntryAboveSigma":2.5,
 "distReentryClearRatio":0.85,"capBuyAtLthSigma":-0.5,"trendReentryRatio":1.02,"capBuyRocThreshold":0,
 "lthSellTiers":[{"sigma":1,"alloc":0.75},{"sigma":1.5,"alloc":0.5},{"sigma":2,"alloc":0.25},{"sigma":2.5,"alloc":0}],
 "lthSellMomoGate":true,"dipRebuyPct":0.1,"dipRebuyAtCbRatio":1.1,"dipRebuyMax":3,"scaleCooldownDays":5}
```

| Basis ($1 000 lump sum, 2017-01-01 → 2026-10-23) | v1 | **v2** |
|---|---|---|
| **Next-day fills, full BitWealth fees** | $2 727 839 · 32.7× · 33 trades | **$3 802 097 · 380 110 % · 45.6× · 49 trades** |
| Same-day fills | 27.6× | 41.8× |
| Exchange fees only (gross) | 64.1× | 90.3× |
| STH cost basis × 0.94 / 0.97 / 1.03 / 1.06 | 10.0× / 16.5× / 20.7× / 8.5× | 13.8× / 21.7× / 26.4× / 11.2× |
| LTH bands × 0.95 / 1.05 | 20.9× / 36.5× | 30.3× / 37.9× |
| Start 2018 / 2019 / 2020 / 2021 / 2022 / 2023 | 36.6× / 11.7× / 11.3× / 8.9× / 4.8× / 1.5× | 45.4× / 14.5× / 14.0× / 11.1× / 5.6× / 1.7× |
| $10 000 + $500/month | 6.7× | 9.2× |
| Max drawdown | 48 % | 48 % |
| Walk-forward years beating HODL | 7/10 | **8/10** |

v2 wins every row with the same drawdown. Where the money comes from: in 2021 v1 held 100 % until the $57k all-out;
v2 sold 25 % at $34.8k, re-bought $32k, sold to 25 % at $48.6k, re-bought $44.7k, sold again at $48.3k/$55.4k,
re-bought $53.5k, then exited at $58.2k/$61.4k. Same pattern Nov-17 ($7.4k → $6.4k → $16.6k) and Nov-24 → Jul-25
($93k/$102k/$108k/$119k slices, $94.7k/$104k re-buys). Only the Dec-24 re-buy was above its slice price (+1.8 %, via
the ≤ 110 % CB trigger); the other five were 3–14 % cheaper. Full logs: `results/v2_r3.log`, `results/v2_robustness.log`,
`results/v1_robustness.log` (local, git-ignored — regenerate with the commands above).

The Admin UI preset *STH CB Hybrid v2* is now the default; the tracker card has a selector for v1 / v2.
Fact sheet: `docs/STH_CB_Hybrid_v2_Fact_Sheet.html` — regenerate its data with
`deno run -A tools/sth_cb_lab/factsheet_data.ts --variant v2` (no flag = the v1 sheet's data).

### Optimising the ladder itself: `ladder_optimize.ts` (2026-10-27)

`optimize.ts` can only pick a ladder from a fixed list. `ladder_optimize.ts` searches the ladder *shape*:

```powershell
deno run -A tools/sth_cb_lab/ladder_optimize.ts --base '{hybrid v2 json}' --climb 15 --walk-forward --wf-top 250
```

- **Phase 0** adds a 10 / 20 / 30 % sell at the LTH PVR **mean** and/or **+0.5σ** to the base ladder — a direct answer to
  "does trimming early help?".
- **Phase 1** enumerates **every** ladder over the bands `--levels 0,0.5,1,1.5,2,2.5` with allocations in `--step 0.1`
  (1 dp) steps, non-increasing from the mean upward (`1.0` at a band = no rung there) — 8 007 ladders — with the
  momentum gate on and off.
- **Phase 2** (`--climb K`) coordinate-descends the re-buy / cooldown / gate knobs for the top K ladders.
- **Phase 3** (`--walk-forward`) scores the top `--wf-top` per calendar year. Output: CSV + top table + a
  "best with / without a rung at each band" summary.

**Findings (lump sum 2017-01-01 → 2026-10-23, full fees, Hybrid v2 base = $3 802 097):**

| Question | Answer |
|---|---|
| Small sell (10–30 %) at the **mean** | **Hurts badly**: −22 % to −36 % NAV, trades 49 → 75. Price spends most of every bull run above the mean, so the rung fires constantly and the re-buy churns |
| Small sell at **+0.5σ** | Mildly negative: −3 % (10 %) to −11 % (30 %), trades 49 → 59 |
| Any ladder that includes a mean rung | Best possible $3.24 M — below v2 |
| Momentum gate off | Best possible $2.73 M — the gate stays essential |
| Dropping the +2.5σ full exit | $4.40 M → $2.10 M — the final all-out stays essential |
| **Optimised sizes** | **`+1σ → 20 %`, `+1.5σ → 10 %`, `+2.5σ → 0 %`** = **$4 398 785 · 52.7× HODL · 48 trades · DD 48 % · WF 8/10 (+15.7 % vs v2)**. Same trigger dates as v2 — only the slice sizes differ |
| Shape of the optimum | A smooth monotone surface: NAV rises steadily the *more* is sold at +1σ and +1.5σ (90 %→$3.3 M … 20 %→$4.4 M). Not a lucky spike. 4-rung `30/20/10/0` = $4.30 M (−2 %) if a gentler profile is preferred |
| Other knobs on top (`--idea v2knobs`, 12 822 configs) | +0.65 % at best (cooldown 4 d, re-buy ≤108 % CB) with 6 extra trades — noise |
| Robustness (`robustness.ts`) | The optimised ladder beats v2 on **every** stress row (CB ±3/6 %, LTH bands ±5 %, all start years, all DCA schedules), same DD, same WF |

Why selling *more* at +1σ wins: the slice is only sold once momentum has turned above +1σ, and the dip re-buy restores 100 %
after a 10 % pull-back (or at ≤110 % CB). The more BTC converted to USDT at the top of the swing, the more is re-bought
lower — it is a mean-reversion trade on the euphoria leg, and the +2.5σ rung still catches the blow-off. Caveat: 5 of 6
historical re-buys were cheaper than their slice; the Mar-21 and Dec-24 re-buys were not, and with 80–90 % sold those cost more.

> **Bug fixed 2026-10-27 (affects earlier search breadth, not results):** `optimize.ts` keyed its "already evaluated"
> map with `JSON.stringify(c, Object.keys(c).sort())`. A replacer *array* filters nested objects too, so the
> `{sigma, alloc}` tiers inside `lthSellTiers` were stripped and every ladder with the same top-level keys collided.
> Earlier v2 runs therefore evaluated far fewer distinct ladders than reported (the v2 winner itself is unaffected —
> it was verified independently). All scripts now use `configKey()` from `lab_core.ts`.

**Promoted (2026-10-27) as "STH_CB hybrid v2.1"** — the gentler 4-rung ladder was chosen over the 3-rung optimum:
`lthSellTiers: [{1→0.3},{1.5→0.2},{2→0.1},{2.5→0}]`, everything else as v2 → **$4 304 977 · 430 398 % · 51.6× HODL ·
49 trades · DD 48 % · WF 8/10**. Default Admin UI preset, tracker row `hybrid_v2_1`, fact sheet
`docs/STH_CB_Hybrid_v2_1_Fact_Sheet.html` (`factsheet_data.ts --variant v2_1`, compares against v2).
Page 4 of the v2 / v2.1 sheets mirrors the LTH PVR one-pager's "Back-Test Performance" page ($2 400 + $200/mo over
1/3/5/7/10 years); the generator's `--period-end YYYY-MM-DD` (default `2026-06-09`, the one-pager's end date) sets the
period end — re-run with a later date when you want the page to move forward in time.

> **Engine fix 2026-11-03 — v2 / v2.1 numbers above this line were produced with a bug.** A slice (R15) and a dip re-buy
> (R16) could cancel each other inside one daily decision (the re-buy saw the fresh slice; the ≤ `dipRebuyAtCbRatio`
> trigger was true; the cooldown had been checked *before* the slice). No order resulted, but a re-buy was consumed and the
> cooldown / tier level reset. On the corrected engine the v2/v2.1 knobs `≤110 % · max 3 · cooldown 5` oscillate against
> the +1σ rung ($4.30 M → $3.87 M, 49 → 65 trades). **Corrected v2.1 = `dipRebuyAtCbRatio 1.05 · dipRebuyMax 1 ·
> scaleCooldownDays 2` → $4 026 777 · 402 578 % · 48.3× HODL · 52 trades · DD 41.9 % · WF 8/10** — what the preset,
> tracker and fact sheet now use. Full audit: `docs/STH_CB_Run_bbef4aaf_Trade_Breakdown.md`. Also: `configDiff()` now
> prints keys a config *removes* relative to the base as `key=off` (an optimiser winner with no cooldown used to print
> as "(defaults)").

### v2.2 — the "no-loss ladder", CB-% rungs tested, and the multi-period harness (2026-11-03)

Starting point: six loss-making trades highlighted in the corrected `bbef4aaf` CSV — (a) ladder round-trips (slice sold
below its re-buy, re-buy above its slice), (b) re-entries above the previous exit (Sep-24, May-25, two ~0.5 % whipsaws),
(c) exits below the entry (Nov-22, Mar-25). Four candidate rules were added as flags (all **off** unless set):

| Flag | Rule | Verdict (10-y table basis, see below) |
|---|---|---|
| `sliceAboveLastBuyPct` | a partial R15 slice is only taken when price ≥ last buy / re-buy × (1 + pct). `0` = simply above | **+5–6 % NAV, removes every (a) loss, replaces the cooldown → adopted** |
| `rebuyBelowLastSellPct` | an R16 re-buy only when price ≤ last slice × (1 − pct) | slightly negative once the slice guard is on — rejected |
| `reentryBelowLastExitPct` | a trend re-entry (R3/R5/R8) only below the last exit price | hurts: misses the Sep-24 / May-25 legs — rejected |
| `exitMinGainPct` | no full exit (R2/R3/R12) unless price ≥ entry × (1 + pct) | hurts badly (rides draw-downs) — rejected |

`lthSellTiers` entries may now use **`cbRatio`** instead of `sigma` (e.g. `{"cbRatio":1.3,"alloc":0.5}` = a rung at 130 %
of the STH cost basis). `ladder_optimize.ts --kind cb --levels 1.05,1.10,…` enumerates such ladders (random sampling with
`--samples N` and `--max-rungs K` when the enumeration is too large). **Result: CB-% ladders in 5 % steps reach ≈ $11.4 M
on the 10-y table basis vs $22.1 M for the LTH-band ladder — about half.** The cost basis is a trend line; euphoria is a
*deviation* and the σ bands measure exactly that. Rejected.

With the slice guard in place, the ladder was re-searched (`ladder_optimize.ts --kind lth --base results/base_C.json`):
an **earlier first rung at +0.5σ** — which hurt on v2 (−3…−11 %) — now helps, because the losing early slices are the ones
the guard skips. **Hybrid v2.2** = corrected v2.1 + `"sliceAboveLastBuyPct":0`, **no cooldown**,
`lthSellTiers: [{0.5→0.5},{1→0.2},{1.5→0.1},{2.5→0}]`:

| | v2.1 (corrected) | **v2.2** | Δ |
|---|---|---|---|
| $1 000 lump 2017-01-01 → 2026-10-23 | $4 026 777 · 48.3× · 52 trades · DD 42 % | **$4 399 250 · 52.7× · 61 trades · DD 42 %** | +9.2 % |
| Walk-forward (standard / 10-y table basis) | 8/10 · 6/11 | **8/10 · 7/11** | better |
| 1 y to 2026-06-09 ($2 400 + $200/mo) | $5 991 | **$6 012** | +0.4 % |
| 3 y | $24 734 | **$27 790** | +12.4 % |
| 5 y | $73 888 | **$82 031** | +11.0 % |
| 7 y | $584 067 | **$637 464** | +9.1 % |
| 10 y | $22 100 781 | **$24 174 129** | +9.4 % |

Drawdowns on the table basis fall too (3 y 22 → 15 %, 5 y 26 → 21 %, 7 y 28 → 24 %). `robustness.ts` beats v2.1 on every
stress row. Deployed EF reproduces the lab exactly (run `9d83751c`). Promoted: default Admin UI preset `hybrid_v2_2`
(new field *Slice only above last buy by %*), tracker row `hybrid_v2_2`, `HYBRID_V2_2` in `factsheet_data.ts`
(`--variant v2_2`, compares with v2.1), fact sheet `docs/STH_CB_Hybrid_v2_2_Fact_Sheet.html`.

**`periods.ts` — the multi-period harness** used for the table above:

```powershell
deno run -A tools/sth_cb_lab/periods.ts --file tools/sth_cb_lab/results/candidates_v22b.json   # [{label, config}, …]
deno run -A tools/sth_cb_lab/periods.ts --extras '{…}' --period-end 2026-06-09 --upfront 2400 --monthly 200
```

For each config it prints the 1/3/5/7/10-year NAVs on the fact-sheet / One-Pager deposit plan (with Std DCA and HODL),
the raw-NAV drawdown per period, and walk-forward on both the standard basis and the 10-y table basis. Pass configs via a
JSON file when there are several — PowerShell mangles long inline JSON. `optimize.ts --idea v22` holds the grid for the
four no-loss flags; `--idea v3` the three rejected ideas from the `bbef4aaf` audit (block exits ≤ LTH −0.5σ, V-bottom exit
skip, lighter first-rung gate).

### v2.3 candidate — why Feb-2026 was missed, and the 4-day capitulation gate (2026-11-06)

**The miss.** Between 2026-02-05 and 03-08 the UTC close was ≤ 75 % of the STH cost basis on **11 days** (low $62,910 =
68 %), yet v2.2 never bought; its first 2026 entry was the R5 ladder at **$81,447** on 05-06 (then a losing R3 exit at
$76,752). Cause: the capitulation confirmation `capBuyRocThreshold 0` is measured on the **2-day momentum ROC**
(`momoLength 2`). R1 therefore needs one close that is simultaneously below the line *and* higher than two days
earlier — in a V-shaped flush with ±10 % days every touch is a down-day and every up-day is already back above 75 %.
Tracker rows say it plainly: `R1 waiting (ROC) — price 73% ≤ 75% of STH CB but ROC -4.4% < thr`.

**Three fixes were built into `decideSthCb` (all opt-in, baseline byte-identical) and tested on UTC closes,
$1 000 lump 2017-01-01 → 2026-11-05, full fees:**

| Idea | Keys | Mechanism | Result vs v2.2 ($2.31M / 30.5× / DD 40 %) |
|---|---|---|---|
| 17 armed buy | `capBuyArmDays`, `capBuyArmCeilingRatio` | a touch arms R1 for N days; fires on the first close with ROC ≥ thr while ratio ≤ ceiling | fixes 2026 but **loses** every ceiling tested: ≤ 77 % → $1.79M; ≤ 80 % → $1.31M. One episode swaps: May-2022 it buys the LUNA bounce at $30,087 instead of the 3AC low at $20,401 |
| 18 split entry | `capBuyTouchAlloc` (own state `capTouchAlloc`, immune to R16) | buy X % ungated on the touch, complete to 100 % once ROC turns | 25–75 % all **halve** NAV ($0.9–1.0M): entering `cap_hold` 2 days earlier shifts the `minHoldDays` window, R2 fires on a different day and the ladder path diverges (chaotic, not an allocation effect) |
| 11 re-tuned | `capBuyRocThreshold` −0.01 / −0.02 / off | | 39.9× / 25.6× / 11.7× — a ±1 % tweak of a 2-day ROC swings the result ±30 %: **knife-edge, rejected** |
| **19 slower gate** | **`capBuyRocLength: 4`** (also 3, 5) | the R1 gate reads its own ROC length (`extra.rocCap`), everything else unchanged | **$2.47M / 32.6× / DD 36 % / 66 trades / WF 7/10**; len 3 = 32.0×, len 5 = 31.6× (plateau); len 7+ collapses (too laggy: late on COVID, misses Jan-2022) |

Per-episode (`episodes.ts`), len 4 skips the false first entry of Feb-2018 ($7,784) and buys $6,796 instead of $7,405,
buys Nov-2018 at $4,296 instead of $4,910, Feb-2026 at $66,973; it pays in fast V-bottoms (COVID $5,313 vs $4,800).
Start-year table, all better: 2017 +7 %, 2019 +10 %, 2020 +9 %, 2021 +19 %, 2022 +18 %, 2023 +17 %, 2024 +19 %, equal or
lower DD and fewer trades throughout. Fact-sheet basis ($2.4k + $200/mo): 1y +16 %, 3y +17 %, 5y +17 %, 7y +11 %, 10y +6 %,
10-y DD 35 % vs 39 %; table-basis walk-forward 6/11 (v2.2 7/11) — the one soft spot. **Caveat:** the knob was chosen with
the full history visible (in-sample like everything else here); the consistency across sub-windows and the plain
mechanism (de-noising, not a new threshold) are the evidence, not the headline.

**Promoted (Davin, 2026-11-06 16:45): folded into `hybrid_v2_2` in place — no v2.3 key.** `tracker_config.hybrid_v2_2.extras`
+ `capBuyRocLength: 4` (migration `20261106_sth_cb_hybrid_v2_2_caproc4.sql`; live customers, the public back-tester and the
tracker all read that row), `HYBRID_V2_2` in `factsheet_data_configs.ts`, Admin UI preset v2.2 (new field *…ROC measured
over (days)* = 4). Re-published: fact-sheet / one-pager / fee-model / OOS data files, website hero & strip (32.6× · $2.47M ·
121 % CAGR · 36 % DD), fact-sheet rule cards and fired lists, marketing chart `sth_cb_5yr` ($52,594 5-y = one-pager).
Live signal on promotion day unchanged (trend_hold, Hold). New helpers: `compare.ts --file cands.json` (NAV / ×HODL / DD /
trades / WF / first 2026 entry per config) and `episodes.ts --file cands.json --pick 0,2` (every capitulation entry side
by side, grouped into episodes).

### Autonomous optimisation sprint (2026-11-07, 2 h): exit gate −3 % + 3-day capitulation ROC — promoted into v2.2

**Protocol (pre-committed):** promotable only if it beats live v2.2 on the full sample, keeps WF ≥ 7/10, wins ≥ 6/8
start years, wins on the fact-sheet contribution basis, and does not worsen true OOS (fit 2015–19 → test 2020–26).

**Search.** `optimize.ts` random 2,500 + climb over 17 knobs around live v2.2 (`data/gridA.json`, `run_opt.ps1`
wrapper — Start-Process strips JSON quotes). Top result 61.7× / WF 8/10 — **rejected as overfit**: the same grid fitted
on 2015–19 only (train-best 5.90×) scores a median 3.68× on 2020–26, below the v2.2 structure's 6.55× there
(`oos_score.ts`). Ablation (`ablate.ts`) showed one knob carried most of it: `momoThreshold −0.02 → −0.03` alone =
42.0×. Sensitivity map (`sens.ts`): the band −0.04…−0.025 is all ≥ 30×, while −0.02 sits at the edge of a cliff
(−0.015 → 25.7×, −0.01 → 13.9×). Single-knob scan on that base (`knobscan.ts`, 8 start years each) found one
interaction: `capBuyRocLength 3` wins 7/8 years on the −0.03 base (4 was better on the −0.02 base). 2-D map
(`pairmap.ts`) from 2017 / 2020 / 2022: a smooth hill peaking at (−0.03, 3), every neighbour above live (−0.02, 4).

| $1k lump 2017→2026-11-05 | live v2.2 (−0.02, 4) | **C2 (−0.03, 3)** |
|---|---|---|
| NAV / ×HODL / CAGR / DD | $2.47M / 32.6× / 121 % / 36 % | **$3.87M / 50.9× / 131 % / 36 %** |
| trades / WF std / WF table | 66 / 7/10 / 6/11 | 65 / 7/10 / **7/11** |
| start 2018 / 2020 / 2022 / 2024 | 37.4× / 6.6× / 4.5× / 1.6× | 57.7× / 9.6× / 5.8× / 2.0× |
| fact-sheet 1/3/5/7/10 y | $5,411 / 22,648 / 66,052 / 431,636 / 17.3M | $5,489 / 23,766 / 73,843 / 524,307 / 22.9M |
| OOS split: train 2015–19 → test 2020–26 | 4.72× → 6.55× | 4.23× → **9.58×** |

**Honest caveats.** The 2015–19 training window does not itself prefer −0.03 (thresholds are flat there, 4.2–4.8×),
so this is a *robustness* move (to the centre of the plateau, away from the cliff) with a post-2017 pay-off, not a
train-selected alpha; the early data is the RB-h1 proxy close series. Episodes (`episodes.ts`): entries equal or
better in every episode except an extra Feb-18 buy at $8.7k; the Jul-26 exit / Aug-26 re-entry round trip disappears
(in market since 30 Jun 2026 → promotion changed no live position). Also rejected in the scan: `exitRocLength` 3–5
(−25…−80 %), `trendExitConfirmDays` 3, `capBuyAtLthSigma` −0.25/−0.75, `cbSlopeDays` 14/30, `momoLength` 3,
`minHoldDays` 20 — all lose in every start year.

**Promoted in place** (Davin's standing preference): `tracker_config.hybrid_v2_2.extras` += `{"momoThreshold":-0.03,
"capBuyRocLength":3}`; `HYBRID_V2_2`; Admin UI preset; data files, website hero/strip (50.9× · $3.87M · 131 % · 36 %),
fact-sheet rule cards and fired lists, marketing chart regenerated. Published OOS strip unchanged (2.1× median — the
honest number).

### Idea 20 — "deep-value override": buy at the LTH −1σ band without the ROC confirmation (tested 2026-12-07, not adopted)

**Why.** 3–5 Dec 2026: $58.9k → $52.9k → $45.5k → **$43,079** (64 % of CB, below LTH −1σ $44,968). v2.2 stayed in cash
on "R1 waiting (ROC)" because ROC(3) was −11 % / −23 % / −27 %. Davin's idea: a close ≤ −1σ from cash buys the next
day, no confirmation. Flags (opt-in, inert in v2.2): `capBuyDeepLthSigma`, optional floor `capBuyDeepRocThreshold` /
`capBuyDeepRocLength`; fires as `R20 Capitulation buy (deep LTH m100)`. Scored with the new **`score_cands.ts`**
(headline, WF, every start year, 2015–19 / 2020→ split, capitulation-buy tally) on UTC closes, $1k 2017→, full fees.

**The evidence base is three events.** First close ≤ −1σ per cluster since 2014:

| first close ≤ −1σ | close | ROC(3) | closes ≤ −1σ in cluster | low in next 90 d | +30 d | +180 d |
|---|---|---|---|---|---|---|
| 2015-01-03 | $281 | −12 % | 251 | $182 (**−35 %**, 11 d later) | −15 % | −9 % |
| 2018-11-24 | $3,932 | −16 % | 126 | $3,212 (**−18 %**, 3 wk later) | +2 % | +100 % |
| 2022-09-06 | $18,791 | −5 % | 98 | $15,781 (**−16 %**, 11 wk later) | +6 % | +19 % |
| 2026-12-05 | $43,079 | −27 % | 1 so far | ? | ? | ? |

Price stayed at/below the band for 3–8 months each time and fell a further 16–35 % after the first touch — there has
never been a need to hurry. Entries that differ from v2.2 (in cash at the time): Mar/Jul/Aug-2015 ($280/$256/$227 vs
$290/$260/$233), **Nov-2018 $3,932 vs $4,265 (8 % cheaper)**, **Nov-2022 FTX $18,547 vs $16,812 (10 % dearer)**,
Dec-2026 $43,079 vs not yet.

**History only (data to 2026-12-02, before this flush):**

| candidate | NAV | Δ | DD | start years worse (of 10) | 2015–19 | 2020→ |
|---|---|---|---|---|---|---|
| v2.2 (live) | $3,881,970 | — | 36 % | — | 4.38× | 12.18× |
| deep −1σ ungated (the idea) | $3,812,065 | −1.8 % | 36 % | 7 (−8.7 % for 2019–22 starts) | 5.02× | 11.12× |
| same, legacy next-day fills | | **+6.9 %** | | | | |
| deep −0.75σ ungated | $3,212,479 | −17.2 % | 38 % | 8 | 4.09× | 11.49× |
| deep −0.5σ ungated (= R14 unconfirmed) | $1,939,476 | −50.0 % | 53 % | 8 | 3.48× | 8.07× |
| no ROC confirmation at all | $1,432,460 | −63.1 % | 53 % | 8 | 3.56× | 5.82× |
| deep −1σ with floor ROC(3) ≥ −5 % | $4,232,891 | +9.0 % | 36 % | 0 | 4.91× | 12.18× |

The sign of the ungated result flips with the fill convention (two trades, one price each) — that is noise, not an
edge. The floored variant's +9 % is **one trade** (Nov-2018 $3,875 vs $4,265); it equals v2.2 in every other episode
and would *not* have fired on 5 Dec 2026 (ROC(3) −27 %). With data to 6 Dec the ungated rule shows +5.6 % — entirely
the one-day mark on the open 5 Dec position ($43,079 → $46,429).

**R1/R14 confirmation re-tuned** (`capBuyRocLength` 2/3/4/5 × `capBuyRocThreshold` −2/0/+2 %): all 11 alternatives
lose to the live 3-day / 0 % (closest: 4-day / −2 % at −1.2 %, better for 2019–21 starts, worse for the other six;
2-day anything −24…−58 % with DD 53 %). Adding the deep rule on top makes every one of them worse again in 2020→.

**Reading.** The confirmation is what protects the strategy (removing it costs 50–63 %); waiving it only at −1σ is
harmless on history but unproven — n = 2 trades since 2017, one each way. Recommendation: leave v2.2 unchanged.
Re-run: `deno run -A tools/sth_cb_lab/score_cands.ts --series close --file tools/sth_cb_lab/data/cands_idea20_A_level.json`
(`_B_deeproc`, `_C_caproc`), then `episodes.ts --file … --pick 0,1`.

### USDPC execution realism: staging band vs USDT floor vs accepting the delay (2026-11-07)

**Why.** VALR's USDPC/USDT market is a single intermittent market-maker quote (≤ ~30–90k when present, absent for
hours, dead at weekends; LIMIT sells never fill; the instant desk refuses USDPC). The simulator had assumed instant,
unlimited conversion at the published price. Three execution-realism params were added to `simulateSthCb`
(`usdpcStagingBandPct`/`usdpcUnstageDays`, `usdpcUsdtFloorFrac`, `usdpcUnstagedFillFrac`/`usdpcUnstagedDelayDays`) and
lab flags `--stage-band --unstage-days --usdt-floor --unstaged-frac --unstaged-delay --no-usdpc`; grid in
`staging_grid.ts` (`--bands 0,0.02 --floors 0,0.3 --extrasFile data/v22_live.json`).

| $1k lump 2017→2026-11-05, v2.2 live config | frictionless | 25 % now, rest +1d | 25 % now, rest +2d | 0 % now, all +3d |
|---|---|---|---|---|
| **USDPC, no mitigation** | **32.6×** | **30.3×** | 24.6× | 22.9× |
| USDPC + 2 % staging band | 26.9× | 27.2× | 25.2× | 24.2× |
| USDPC + 30 % USDT floor | 29.9× | 27.8× | 22.5× | 21.1× |
| **Plain USDT (no yield, no risk)** | **24.2×** | 24.2× | 24.2× | 24.2× |

Fact-sheet basis ($2.4k + $200/mo, 10 y): 4.6× / 4.3× / 3.5× / 3.2× for the no-mitigation row vs 3.46× plain USDT.

**Findings.** (1) **Staging cannot be cheap for this strategy**: 87 % of its cash days are within 2 % of some live
trigger (it exits near the cost basis and re-enters near it, and partial-ladder periods sit near the dip re-buy level),
so any band ≈ switching the yield off; 46–53 staging episodes also double the conversion fees. (2) A **USDT floor**
loses in every column — the yield it forgoes exceeds the delay it avoids. (3) The only lever that matters is the
**conversion delay itself**: ≤ 1 day keeps USDPC clearly ahead of plain USDT (30.3× vs 24.2×); at 2 days the advantage
is gone (24.6×); at 3 days USDPC is worse than holding USDT. (4) Delay is a function of order size ÷ maker capacity
(≈ $100–200k per weekday, zero at weekends), i.e. **of AUM**. Weekend signals (2/7 of entry days) face ≥ 2-day delays
regardless. **Recommendation:** do not promote staging or a floor. Keep USDPC on while aggregate STH_CB USDPC can be
turned in about a day (≈ $100k), switch new STH_CB cash to plain USDT beyond that, disclose the 24.2× (USDT) figure
alongside the 32.6×, and pursue a liquidity arrangement with VALR/the issuer as the real fix. Model caveat: the
penalty is applied to the whole buy including any USDT already on hand (slightly pessimistic for the floor rows).

### Client one-pager & commercial fee model data: `one_pager_data.ts` (2026-11-03)

```powershell
deno run -A tools/sth_cb_lab/fetch.ts                       # refresh data/series.json to the latest close first
deno run -A tools/sth_cb_lab/one_pager_data.ts [--end YYYY-MM-DD]
```

Runs the Hybrid v2.2 configuration (imported from `factsheet_data_configs.ts`, which now holds all promoted configs so
scripts can import them without running a generator) on the deposit plan $2,400 + $200/month for 1/3/5/7/10-year windows
ending on `--end` (default = latest close; **start = end − N years**, the website's trailing-window convention, so the
5-year row equals the figure on `website/sth-cb.html`). Writes two files:

| File | Consumer | Contents |
|---|---|---|
| `docs/sth_cb_one_pager_data.js` (`window.STHCB_OP`) | `docs/STH_CB_One_Pager.html` | headline ($1k lump 2017→end, ×HODL, CAGR, DD, walk-forward years won/lost), per-period strategy / Std DCA / HODL rows (final NAV, invested, CAGR, raw-NAV max DD, deposit-neutral Sharpe, ROI), weekly 5-y and 10-y NAV series |
| `docs/chart-data-daily-sth-cb.js` (`_scb*`) | `docs/fee-model-sth-cb.html` | the exact contract of `gen-chart-js-daily.ps1` / `chart-data-daily.js` with prefix `_lth` → `_scb`: gross daily NAV (all fees 0, USDPC on), net daily NAV for the management and platform plans, per-period anchors (invested, netNav, fee, perfFee, exchRebate, days) for both plans, per-day 50 % VALR rebate series, monthly net NAV, plus weekly `_scb5_raw/_scb10_raw` |

The fee model snaps to the anchors (✓ "matched to back-tester") when its inputs equal the product defaults; the script
asserts that the one-pager's 5-year management row equals the fee-model anchor. `docs/STH_CB_One_Pager.pdf` is produced
from the HTML with headless Chrome (`chrome --headless=new --print-to-pdf=… --no-pdf-header-footer docs/STH_CB_One_Pager.html`).

### True out-of-sample test: `--idea oos` + `oos_score.ts` (2026-11-03) — **read this before quoting any multiple**

Everything above (and every published fact sheet / website / one-pager figure) is **in-sample**: the parameters were fitted
on 2017–2026 and then judged on windows inside 2017–2026. The lab's `--walk-forward` only re-runs each year with the
*same* parameters — it tests path independence, not over-fitting. This test fits on one half of history and scores the
other half untouched:

```powershell
# 1. fit on the TRAINING window only (full v2.2 design space, random 30k + climb 10 + WF on top 300, ~3–5 min)
deno run -A tools/sth_cb_lab/optimize.ts --idea oos --mode random --samples 30000 --climb 10 --walk-forward --wf-top 300 --start 2015-01-04 --end 2019-12-31 --upfront 1000 --monthly 0
# 2. score the winners on the TEST window they never saw (+ HODL, ChartInspect raw, production v2.2 as references)
deno run -A tools/sth_cb_lab/oos_score.ts --csv tools/sth_cb_lab/results/<timestamp>_oos_nav_vs_hodl_wf.csv --test-start 2020-01-01 --test-end 2026-11-02 --upfront 105000
```

`oos_score.ts` ranks the training results under three honest selection rules (A: best in-sample NAV÷HODL, B: best
training walk-forward, C: best Calmar) and prints the test-window result for the top-N of each. Results, $105k lump:

| Split | Fitted in-sample ×HODL | **Out-of-sample ×HODL** (A median / range) | ChartInspect raw (never fitted) | Production v2.2 (fitted incl. test window) |
|---|---|---|---|---|
| fit 2015–19 → test **2020–26** | 8.0× | **1.90×** (1.56–2.36×, 20/20 beat HODL, DD ≈ 30 %) | 2.16× | 11.93× |
| fit 2020–26 → test **2015–19** | 15.5× | **1.71×** (1.42–2.61×, 20/20 beat HODL, DD ≈ 60 %) | 2.00× | 3.76× |

**Conclusion:** the idea generalises in *direction* — every out-of-sample winner still beats buy-and-hold, with a lower
drawdown in the 2020s — but the *magnitude* does not: an honest expectation is **≈ 1.5–2× HODL over a multi-year window**,
i.e. roughly what ChartInspect's un-optimised rules deliver. The 8–15× in-sample multiples (and the 52.7× / 439 825 %
headline) are mostly curve-fit. Interestingly the 2015–19 fit independently re-discovered the v2.2 ladder
(+0.5σ 50/20/10/0 %, momentum-gated), so the ladder shape is robust; it is the entry/exit thresholds that over-fit.
Logs: `results/oos_train_2015_2019.log`, `oos_test_2020_2026.log`, `oos_train_2020_2026.log`, `oos_test_2015_2019.log`.

Reminder when writing scorers: partial configs must be merged over `DEFAULT_STH_CB_CONFIG` (as `labArgsFrom` does) —
passing `HYBRID_V2_2` raw silently runs with `momoEnabled` undefined (gate off) and gives a different NAV.

**Publishing the OOS evidence — `oos_data.ts`.** Every public surface shows the in-sample and out-of-sample figures side by
side (website, one-pager, v2.2 fact sheet, fee model). They all read one generated file:

```powershell
deno run -A tools/sth_cb_lab/oos_data.ts --forward results/<fit 2015-2019>.csv --reverse results/<fit 2020-2026>.csv
#  → docs/sth_cb_oos_data.js + website/js/sth_cb_oos_data.js   (window.STHCB_OOS)
```

Re-run the two `--idea oos` fits and this script whenever the data end moves or the strategy changes; never hand-edit
the numbers on the pages. The file also carries the forward #1 config run on the website's $2,400 + $200/mo plan
(1/3/5 y) so the "same deposits, out-of-sample" table is like-for-like with the in-sample KPI tiles.

## Typical workflow

```powershell
deno run -A tools/sth_cb_lab/fetch.ts                                      # 1. fresh data
deno run -A tools/sth_cb_lab/run.ts                                        # 2. baseline report
deno run -A tools/sth_cb_lab/optimize.ts --idea base --walk-forward        # 3. tune the core thresholds robustly
deno run -A tools/sth_cb_lab/optimize.ts --idea 1 --walk-forward --base '{"trendExitRatio":0.97}'   # 4. add ideas on top of the winner
deno run -A tools/sth_cb_lab/run.ts --extras '{...}' --walk-forward        # 5. inspect the fill trail of the candidate
# 6. paste into the Admin UI with the same window → charts + companion LTH PVR comparison
```

---

## Adding a new idea (for the developer)

1. Add the flag to `SthCbConfig` and its behaviour to `decideSthCb()` in
   `sth_cb_strategy_logic.ts`, plus a unit test (`deno test supabase/functions/_shared/sth_cb_strategy_logic.test.ts`).
2. If it needs a new daily input (like the cost-basis slope), derive it in `sth_cb_simulator.ts` (`extraAt`).
3. Add the key to `EXTRA_CONFIG_KEYS` in the simulator and a grid entry in `ideas.ts`.

No database change is needed — the flag travels in `bt_params.extras`.

---

# Part 2 — LTH PVR engine on STH-CB bands (`lth_run.ts`, `lth_optimize.ts`)

A second experiment lives in the same folder: keep the **three LTH PVR pillars** — (1) tiered buy sizes
B1–B5 below the mean and tiered sell sizes B6–B11 above it, (2) the momentum filter on the middle sell
tiers, (3) bear-pause with retrace buys — but replace the LTH PVR bands with bands drawn around the
**STH cost basis**. In the database this is the band source **`sth_cb`** (next to `rb` and `ci`).

## How the bands are defined

Mean band = STH cost basis. The ±σ unit comes from one of two definitions (`--bands` spec):

| Spec | Meaning |
|---|---|
| `sth_pvr:auto` | σ-unit = expanding std-dev of STH market cap ÷ STH supply (so +1σ is "STH PVR = +1"), multiplied by the expanding std-dev of the STH PVR series — the faithful analogue of how the LTH PVR bands are built |
| `sth_pvr:2` | Same unit, fixed multiplier 2 (any number works) |
| `ratio_sigma:365:1` | σ = std-dev of ln(price ÷ cost basis) over the last 365 days (0 = all history), multiplier 1; bands are `cb × exp(±kσ)` |

The code is `supabase/functions/_shared/sth_cb_bands.ts`; the database copy (`lth_pvr.sth_cb_bands_daily`)
is recomputed from `lth_pvr.onchain_pvr_daily` every day by `ef_fetch_onchain_pvr` using the definition
stored in `lth_pvr.sth_cb_band_params`. Changing the definition = `UPDATE` that row + call the function
with `{ "sth_cb_bands": "backfill" }`.

## Commands

```powershell
deno run -A tools/sth_cb_lab/lth_run.ts --start 2017-01-01 --end 2026-10-23 --upfront 1000 --monthly 0          # production LTH params on sth_pvr:auto
deno run -A tools/sth_cb_lab/lth_run.ts ... --bands ratio_sigma:365:1                                           # another band definition
deno run -A tools/sth_cb_lab/lth_run.ts ... --genes '{...}' --walk-forward                                      # a specific candidate (paste from the optimiser)
deno run -A tools/sth_cb_lab/lth_optimize.ts --start 2017-01-01 --end 2026-10-23 --upfront 1000 --monthly 0     # full search
```

`lth_optimize.ts` searches 18 "genes" (band spec, B1–B11, momentum length/threshold, bear-pause
enter/exit σ, retrace on/off + base) in three phases: ~4 800 *structured* seeds (sensible lump-sum shapes)
plus random samples → coordinate-descent hill-climbing from the top K → walk-forward scoring of the top M.
It prints the **baseline**, the **max in-sample** result, the **most robust** result (most calendar years
beating HODL) and whether anything cleared `--target` (default 200 000 %). Flags: `--samples`, `--climb`,
`--passes`, `--wf-top`, `--seed`, `--seedgenes '{...}'`, `--lock '{"bandSpec":"sth_pvr:2"}'`,
`--objective roi|nav_vs_hodl|cagr|sharpe|calmar`, `--no-structured`.

> Note: the LTH PVR engine fills at the **signal close** (that is how the production LTH PVR back-tester
> works), unlike the STH_CB strategy's next-day default.

## Result of the 2026-10-25 campaign (target: >200 000 % ROI, $1 000 lump sum, 2017-01-01 → 2026-10-23, full BitWealth fees)

Two campaigns, **27 122 configurations** evaluated.

| | ROI | NAV | × HODL | Max DD | WF years |
|---|---|---|---|---|---|
| Production LTH PVR params on `sth_pvr:auto` | 1 930 % | $20 304 | 0.24× | 76 % | — |
| **Best found** (`sth_pvr:2`, all-in below mean, sell 10 %/day in +0.5–1σ only when 3-day ROC > 20 %, 20 %/day above +2.5σ, pause 2σ → −0.5σ) | **18 201 %** | $183 005 | 2.19× | 77 % | 4/10 |
| Same, without BitWealth fees (gross) | 32 788 % | $328 883 | 3.94× | | |
| For reference: ChartInspect STH_CB rules on the same basis | 55 824 % | $559 239 | 6.70× | 52 % | |
| Target | 200 000 % | $2 001 000 | 24× | | |

**The target was not reached, and the search shows why it cannot be with these three pillars.** Both
campaigns converge on the same flat plateau (dozens of neighbouring configs give the identical result),
which is the signature of a structural ceiling rather than an under-searched space:

- The LTH pillars only **buy below the mean** and **sell into strength above it**. They have no
  trailing exit — nothing sells when price falls from +1σ back through the cost basis — so the portfolio
  rides every bear market down (max drawdown 77 %, the same as HODL). The one rule that made
  ChartInspect's STH_CB strategy work was precisely that −5 % exit below the cost basis.
- The only re-entry above the mean is the retrace exception, which is too narrow to re-board a trend.
- A lump sum removes the engine's main lever: the B1–B5 tiers were designed to size *monthly inflows*,
  not to time a single stake.
- Fees matter at this scale: 1 % management + 10 % performance take the gross 32 788 % down to 18 201 %.

The best configuration is saved as the variation template **"STH-CB Bands v1 (lump-sum optimised,
experimental)"** and `band_source = 'sth_cb'` is selectable in the Admin back-tester, simulator and
optimizer. Treat it as a research artefact: it beats HODL in only 4 of 10 calendar years.

---

# Part 3 — MSTR overlay (`fetch_mstr.ts`, `mstr_overlay.ts`)

**Hypothesis (Davin, 2026-11-05):** MicroStrategy (MSTR; VALR tokenised stock `MSTRX/USDT`) behaves like a leveraged
version of BTC, so the *same* daily STH_CB allocation decisions — still decided on BTC — should work, amplified, when
executed on MSTR. Nothing is refitted on MSTR; it is a pure overlay, which makes MSTR a genuine out-of-sample test of
the signal (the config was fitted on BTC prices only).

## Commands

```powershell
deno run -A tools/sth_cb_lab/fetch_mstr.ts                 # Yahoo Finance chart API (free, no key) → data/mstr_daily.json
deno run -A tools/sth_cb_lab/mstr_overlay.ts --csv         # hybrid_v2_2, $10k lump, 8 bps BTC / 10 bps MSTR
deno run -A tools/sth_cb_lab/mstr_overlay.ts --upfront 2400 --monthly 200 --eq-bps 60 --periods 2020-08-11,2022-01-01,2024-01-01
deno run -A tools/sth_cb_lab/fetch_mstr.ts --symbol MSTU   # any Yahoo ticker; then --symbol MSTU on the overlay
```

Method: run the simulator on BTC (`daily: true`) → take `signal_target_alloc` → on each MSTR trading day use the latest
BTC signal dated *before* that day (weekend signals execute Monday) and rebalance to `target × NAV` at the close when
the target changes or new cash arrives (Policy A); all-in / all-out like the BTC engine; idle cash earns 0 on both
legs; BTC leg uses exchange-only fees so the comparison is like for like.

## Result (2026-11-05, hybrid_v2_2, $10 000 lump sum, to 2026-11-02)

| start | BTC HODL | BTC strat (× HODL) | MSTR HODL | MSTR strat (× MSTR HODL) | MSTR strat ÷ BTC strat | max DD BTC strat / MSTR strat / MSTR HODL | trades |
|---|---:|---:|---:|---:|---:|---|---|
| 2020-08-11 (first MSTR BTC buy) | $66,954 | $775,369 (11.6×) | $96,841 | $3,435,146 (35.5×) | 4.4× | −25 % / −52 % / −89 % | 42 / 38 |
| 2022-01-01 | $16,459 | $120,084 (7.3×) | $23,399 | $714,060 (30.5×) | 6.0× | −25 % / −52 % / −83 % | 29 / 25 |
| 2023-01-01 | $46,883 | $113,952 (2.4×) | $90,077 | $557,839 (6.2×) | 4.9× | −19 % / −36 % / −83 % | 22 / 20 |
| 2024-01-01 | $18,049 | $44,435 (2.5×) | $19,066 | $119,114 (6.3×) | 2.7× | −16 % / −35 % / −83 % | 18 / 18 |
| 2025-01-01 | $8,261 | $20,413 (2.5×) | $4,354 | $26,298 (6.0×) | 1.3× | −11 % / −23 % / −82 % | 11 / 11 |

With $2 400 + $200/month and a punitive 60 bps per MSTR trade (VALR's MSTRX spread is ≈ 1 %): from 2020-08-11 the MSTR
leg ends at $1.32 M vs $359 k for the BTC strategy (3.7×) and 21.5× MSTR HODL; from 2024-01-01 $49.7 k vs $25.1 k.

**Daily log-return relationship** (common trading days; note BTC "closes" 00:00 UTC, MSTR 21:00 UTC, which depresses the
measured correlation):

| window | n | corr | beta | up-capture | down-capture |
|---|---:|---:|---:|---:|---:|
| 2017-01 → 2020-08-10 (software company) | 906 | 0.03 | 0.01 | — | — |
| 2020-08-11 → end (BTC treasury era) | 1564 | 0.56 | 1.07 | 1.18 | 1.18 |
| 2025-01 → end | 459 | 0.49 | 1.10 | 1.21 | 1.36 |
| last 250 trading days | 248 | 0.54 | 1.24 | 1.28 | 1.43 |

**Segments** (2020-08-11 →, BTC decides): 12 in-market segments — median BTC +27 %, median MSTR +44 %, MSTR beat BTC in
7/12 and was positive in 10/12; 11 out-of-market gaps — median BTC −19 %, median MSTR −9 %, MSTR fell in 6/11. The
exits that mattered most for MSTR: 2021-10→2022-01 (−53 %), 2022-04→06 (−64 %), 2025-10→2026-02 (−52 %),
2026-05→06 (−53 %). The one bad in-market call: 2025-05→10 (BTC +14 %, MSTR −32 % — mNAV premium compression).

## Reading it honestly

- **The theory holds in direction but MSTR is not a clean 1.5–2× BTC.** Correlation is only ≈ 0.5 and realised beta
  1.1–1.4: roughly half of MSTR's daily variance is idiosyncratic (mNAV premium, equity issuance, index flows). The
  overlay works because the *big* BTC regime calls (2021, 2022, late-2025) coincide with MSTR's largest drawdowns and
  MSTR's upside capture is 1.2–1.4× inside the in-market segments, not because MSTR tracks BTC day to day.
- **Only 6 years / 12 segments of evidence**, all in-sample for the BTC side. Before Aug-2020 MSTR had no BTC
  exposure at all, so nothing older can be used. Treat the 35× as "the hypothesis is worth a small sleeve", not as a
  forecast.
- **Drawdown doubles.** −52 % vs −25 % for the same signal path; a client who tolerates the BTC version may not
  tolerate this one.
- **VALR MSTRX execution is thin**: `MSTRXUSDT` minBase 0.001, maxBase 56 / maxQuote 7 500 USDT *per order*, tick 0.01,
  24 h volume ≈ 130 shares (≈ $18 k) and a bid/ask of ≈ 1 % (143.74 / 145.16 on 2026-11-04). A 10 bps assumption is
  optimistic — budget 50–100 bps per side, and orders above $7.5 k must be split. Tokenised stocks also carry issuer
  (xStocks/Backed) and corporate-action risk that BTC does not.
- **Ideas if this goes further** (lab-first, no DB work yet): (1) a *relative-strength switch* — hold MSTR instead of
  BTC only while MSTR's 50-day return ≥ BTC's (would have dodged the 2025-05→10 segment); (2) an *mNAV gate* using
  MSTR market cap ÷ BTC holdings (needs a holdings series); (3) a *split sleeve* (e.g. 80 % BTC / 20 % MSTR on the same
  signals) to keep the BTC-level drawdown while adding convexity; (4) test the 2× ETFs (`MSTU`, `MSTX`) with
  `--symbol` to see whether plain leverage does the same job without the mNAV risk.

Outputs: `results/mstr_overlay_summary_*.csv`, `results/mstr_overlay_daily_<start>_*.csv` (MSTR + BTC NAV paths and the
target allocation per day), `results/mstr_overlay_segments_*.csv`.
