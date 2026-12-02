/** Market regime, breadth history, sector rotation, macro summary, historical context, seasonality. Descriptive only. */
import { addDays } from '../core/calendar.js';
import type { Config } from '../core/config.js';
import { isNum, mean, median, percentileOf, quantile, stdev } from '../core/math.js';
import { MACRO_SERIES } from '../providers/types.js';
import type { CompanyRow, Analysis } from '../screening/pipeline.js';
import type { Db } from '../storage/db.js';
import { loadMacro } from '../storage/repository.js';
import { drawdownSeries, rollingPriorExtreme, sma } from './indicators.js';

export interface BreadthPoint {
  date: string;
  n_sma50: number;
  above_sma50: number;
  n_sma200: number;
  above_sma200: number;
  n_252: number;
  new_highs: number;
  new_lows: number;
  advances: number;
  declines: number;
  median_ret_1d: number | null;
}

/**
 * Breadth on the instrument set given (current-universe retrospective unless a historical universe was loaded).
 * Each point reports numerator and denominator.
 */
export function breadthHistory(rows: CompanyRow[], dates: string[]): BreadthPoint[] {
  const idx = new Map(dates.map((d, k) => [d, k]));
  const pts: BreadthPoint[] = dates.map((date) => ({ date, n_sma50: 0, above_sma50: 0, n_sma200: 0, above_sma200: 0, n_252: 0, new_highs: 0, new_lows: 0, advances: 0, declines: 0, median_ret_1d: null }));
  const rets: number[][] = dates.map(() => []);
  for (const r of rows) {
    const s = r.series;
    if (!s || s.adj.length < 2) continue;
    const c = s.adj.map((b) => b.close);
    const s50 = sma(c, 50);
    const s200 = sma(c, 200);
    const priorHi = rollingPriorExtreme(s.adj.map((b) => b.high), 252, 'max');
    const priorLo = rollingPriorExtreme(s.adj.map((b) => b.low), 252, 'min');
    for (let k = 0; k < c.length; k++) {
      const di = idx.get(s.dates[k]!);
      if (di === undefined) continue;
      const p = pts[di]!;
      if (isNum(s50[k])) {
        p.n_sma50++;
        if (c[k]! > s50[k]!) p.above_sma50++;
      }
      if (isNum(s200[k])) {
        p.n_sma200++;
        if (c[k]! > s200[k]!) p.above_sma200++;
      }
      if (k > 0) {
        const rr = c[k]! / c[k - 1]! - 1;
        rets[di]!.push(rr);
        if (rr > 0) p.advances++;
        else if (rr < 0) p.declines++;
      }
      if (isNum(priorHi[k]) && isNum(priorLo[k])) {
        p.n_252++;
        if (s.adj[k]!.high > priorHi[k]!) p.new_highs++;
        if (s.adj[k]!.low < priorLo[k]!) p.new_lows++;
      }
    }
  }
  pts.forEach((p, k) => (p.median_ret_1d = median(rets[k]!)));
  return pts;
}

export interface Regime {
  label: 'SUPPORTIVE' | 'MIXED' | 'WEAK' | 'UNKNOWN';
  facts: Record<string, number | string | boolean | null>;
  conflicts: string[];
  data_confidence: 'HIGH' | 'MEDIUM' | 'LOW';
}

export function marketRegime(a: Analysis, breadth: BreadthPoint[], cfg: Config): Regime {
  const s = a.benchSeries;
  if (!s || s.adj.length < 220) return { label: 'UNKNOWN', facts: { reason: 'benchmark history < 220 sessions' }, conflicts: [], data_confidence: 'LOW' };
  const c = s.adj.map((b) => b.close);
  const s200 = sma(c, 200);
  const i = c.length - 1;
  const above = c[i]! > s200[i]!;
  const rising = s200[i]! > s200[i - 20]!;
  const b = breadth[breadth.length - 1];
  const b20 = breadth[breadth.length - 21];
  const br = b && b.n_sma200 ? b.above_sma200 / b.n_sma200 : null;
  const brPrev = b20 && b20.n_sma200 ? b20.above_sma200 / b20.n_sma200 : null;
  const dd = drawdownSeries(s.tr ?? c);
  const facts = {
    benchmark: a.benchSymbol,
    close_adj: c[i]!,
    sma200: s200[i]!,
    above_sma200: above,
    sma200_rising_20d: rising,
    breadth_above_sma200: br,
    breadth_denominator: b?.n_sma200 ?? 0,
    breadth_change_20d: isNum(br) && isNum(brPrev) ? br - brPrev : null,
    benchmark_drawdown: dd[dd.length - 1]!,
    ret_63: c[i]! / c[i - 63]! - 1,
    ret_126: c[i]! / c[i - 126]! - 1,
  };
  const conflicts: string[] = [];
  let label: Regime['label'];
  if (above && rising && isNum(br) && br >= cfg.regime.breadth_supportive) label = 'SUPPORTIVE';
  else if (!above && isNum(br) && isNum(brPrev) && br < brPrev) label = 'WEAK';
  else label = 'MIXED';
  if (above && isNum(br) && br < cfg.regime.breadth_supportive) conflicts.push('index above SMA200 but breadth below threshold (narrow market)');
  if (!above && isNum(br) && br >= cfg.regime.breadth_supportive) conflicts.push('index below SMA200 but breadth supportive');
  const conf = (b?.n_sma200 ?? 0) >= 100 ? 'HIGH' : (b?.n_sma200 ?? 0) >= 20 ? 'MEDIUM' : 'LOW';
  return { label, facts, conflicts, data_confidence: conf };
}

export interface SectorRow {
  sector: string;
  members: number;
  breadth_above_sma50: number | null;
  breadth_above_sma200: number | null;
  ew_ret_21: number | null;
  ew_ret_63: number | null;
  ew_ret_126: number | null;
  rel_ret_63: number | null;
  rank_now: number | null;
  rank_4w_ago: number | null;
  rank_12w_ago: number | null;
  rank_change_4w: number | null;
  rank_change_12w: number | null;
  median_revenue_yoy: number | null;
  median_operating_margin: number | null;
  median_ps: number | null;
  strong_share: number | null;
  top_names: string;
  concentration_top3: number | null;
  etf_proxy: string | null;
  etf_ret_63: number | null;
}

/**
 * Equal-weight sector index: daily mean of member returns where the member traded on both days
 * (daily rebalance, no survivors-only averaging of today's prices).
 */
export function sectorIndex(members: CompanyRow[], dates: string[]): (number | null)[] {
  const idx = new Map(dates.map((d, k) => [d, k]));
  const sums = new Array<number>(dates.length).fill(0);
  const counts = new Array<number>(dates.length).fill(0);
  for (const r of members) {
    const s = r.series;
    if (!s) continue;
    const px = s.tr ?? s.adj.map((b) => b.close);
    for (let k = 1; k < px.length; k++) {
      const di = idx.get(s.dates[k]!);
      if (di === undefined || s.dates[k - 1] !== dates[di - 1]) continue;
      sums[di] = sums[di]! + px[k]! / px[k - 1]! - 1;
      counts[di] = counts[di]! + 1;
    }
  }
  const out: (number | null)[] = [];
  let level = 100;
  for (let k = 0; k < dates.length; k++) {
    if (counts[k]! > 0) level *= 1 + sums[k]! / counts[k]!;
    out.push(counts[k]! > 0 || k === 0 ? level : out[k - 1] ?? null);
  }
  return out;
}

export function sectorAnalysis(a: Analysis, cfg: Config): { rows: SectorRow[]; history: { date: string; sector: string; ew_index: number | null; members_traded: number }[] } {
  const dates = a.benchSeries?.dates ?? [];
  const pool = a.rows.filter((r) => (r.branch === 'MAIN' || r.branch === 'EMERGING' || r.branch === 'MISSING_DATA') && r.primary_class);
  const sectors = [...new Set(pool.map((r) => r.sector))].sort();
  const idxBy = new Map<string, (number | null)[]>();
  for (const s of sectors) idxBy.set(s, sectorIndex(pool.filter((r) => r.sector === s), dates));
  const n = dates.length - 1;
  const retAt = (series: (number | null)[], end: number, len: number) => {
    const a1 = series[end - len];
    const b1 = series[end];
    return isNum(a1) && isNum(b1) && a1 > 0 ? b1 / a1 - 1 : null;
  };
  const benchArr = dates.map((d) => a.bench.get(d) ?? null);
  const rankAt = (end: number): Map<string, number> => {
    const vals = sectors.map((s) => ({ s, v: end - 63 >= 0 ? retAt(idxBy.get(s)!, end, 63) : null })).filter((x) => isNum(x.v));
    vals.sort((x, y) => y.v! - x.v! || x.s.localeCompare(y.s));
    return new Map(vals.map((x, k) => [x.s, k + 1]));
  };
  const rNow = rankAt(n);
  const r4 = rankAt(n - 20);
  const r12 = rankAt(n - 60);
  const etfRet = (sym: string | undefined) => {
    const r = sym ? a.rows.find((x) => x.symbol === sym) : undefined;
    return r?.price?.ret_63 ?? null;
  };
  const rows: SectorRow[] = sectors.map((s) => {
    const mem = pool.filter((r) => r.sector === s);
    const f = (k: keyof NonNullable<CompanyRow['price']>) => mem.map((r) => r.price?.[k]).filter((v) => typeof v === 'boolean') as boolean[];
    const a50 = f('above_sma50');
    const a200 = f('above_sma200');
    const ser = idxBy.get(s)!;
    const ew63 = n >= 63 ? retAt(ser, n, 63) : null;
    const b63 = n >= 63 ? retAt(benchArr, n, 63) : null;
    const strong = mem.filter((r) => (r.rs_percentile ?? 0) >= 0.8).length;
    const caps = mem.map((r) => ({ s: r.symbol, c: r.val?.market_cap ?? null })).filter((x) => isNum(x.c)).sort((x, y) => y.c! - x.c!);
    const totalCap = caps.reduce((t, x) => t + x.c!, 0);
    const topRs = [...mem].sort((x, y) => (y.rs_percentile ?? -1) - (x.rs_percentile ?? -1)).slice(0, 3);
    const etf = cfg.benchmarks.sector_etfs[s];
    return {
      sector: s,
      members: mem.length,
      breadth_above_sma50: a50.length ? a50.filter(Boolean).length / a50.length : null,
      breadth_above_sma200: a200.length ? a200.filter(Boolean).length / a200.length : null,
      ew_ret_21: n >= 21 ? retAt(ser, n, 21) : null,
      ew_ret_63: ew63,
      ew_ret_126: n >= 126 ? retAt(ser, n, 126) : null,
      rel_ret_63: isNum(ew63) && isNum(b63) ? (1 + ew63) / (1 + b63) - 1 : null,
      rank_now: rNow.get(s) ?? null,
      rank_4w_ago: r4.get(s) ?? null,
      rank_12w_ago: r12.get(s) ?? null,
      rank_change_4w: rNow.has(s) && r4.has(s) ? r4.get(s)! - rNow.get(s)! : null,
      rank_change_12w: rNow.has(s) && r12.has(s) ? r12.get(s)! - rNow.get(s)! : null,
      median_revenue_yoy: median(mem.map((r) => r.fund?.revenue_yoy).filter(isNum)),
      median_operating_margin: median(mem.map((r) => r.fund?.operating_margin_ttm).filter(isNum)),
      median_ps: median(mem.map((r) => r.val?.ps_ttm).filter(isNum)),
      strong_share: mem.length ? strong / mem.length : null,
      top_names: topRs.map((r) => r.symbol).join(' '),
      concentration_top3: totalCap > 0 ? caps.slice(0, 3).reduce((t, x) => t + x.c!, 0) / totalCap : null,
      etf_proxy: etf ?? null,
      etf_ret_63: etfRet(etf),
    };
  });
  const history: { date: string; sector: string; ew_index: number | null; members_traded: number }[] = [];
  // weekly checkpoints to keep the file compact
  for (let k = 0; k < dates.length; k += 5) for (const s of sectors) history.push({ date: dates[k]!, sector: s, ew_index: idxBy.get(s)![k] ?? null, members_traded: 0 });
  return { rows, history };
}

export interface MacroSummaryRow {
  series_id: string;
  label: string;
  units: string;
  transform: string;
  last_date: string | null;
  last_vintage: string | null;
  value: number | null;
  value_1m: number | null;
  value_3m: number | null;
  value_12m: number | null;
  change_12m: number | null;
  change_units: string;
  percentile_10y: number | null;
  min_10y: number | null;
  max_10y: number | null;
  observations: number;
  note: string;
}

/** Macro levels using only vintages known at as-of. CPI/PCE/INDPRO/GDP shown as YoY % computed from the index. */
export async function macroSummary(db: Db, asOf: string): Promise<MacroSummaryRow[]> {
  const out: MacroSummaryRow[] = [];
  for (const s of MACRO_SERIES) {
    const obs = (await loadMacro(db, s.id, asOf)).filter((o) => isNum(o.value));
    let series = obs.map((o) => ({ date: o.date, value: o.value!, vintage: o.vintage }));
    if (s.transform === 'yoy') {
      const byDate = new Map(series.map((o) => [o.date, o.value]));
      series = series
        .map((o) => {
          const prev = byDate.get(`${Number(o.date.slice(0, 4)) - 1}${o.date.slice(4)}`);
          return isNum(prev) && prev > 0 ? { ...o, value: (o.value / prev - 1) * 100 } : null;
        })
        .filter((x): x is { date: string; value: number; vintage: string } => x !== null);
    }
    const last = series[series.length - 1];
    const at = (days: number) => {
      if (!last) return null;
      const target = addDays(last.date, -days);
      const c = [...series].reverse().find((o) => o.date <= target);
      return c?.value ?? null;
    };
    const tenY = last ? series.filter((o) => o.date >= addDays(last.date, -3653)).map((o) => o.value) : [];
    const v12 = at(365);
    out.push({
      series_id: s.id,
      label: s.label,
      units: s.transform === 'yoy' ? 'percent YoY (computed from index)' : s.units,
      transform: s.transform,
      last_date: last?.date ?? null,
      last_vintage: last?.vintage ?? null,
      value: last?.value ?? null,
      value_1m: at(30),
      value_3m: at(91),
      value_12m: v12,
      change_12m: last && isNum(v12) ? last.value - v12 : null,
      change_units: s.transform === 'yoy' || s.units.startsWith('percent') ? 'percentage points' : s.units,
      percentile_10y: last ? percentileOf(tenY, last.value) : null,
      min_10y: tenY.length ? Math.min(...tenY) : null,
      max_10y: tenY.length ? Math.max(...tenY) : null,
      observations: tenY.length,
      note: !last ? 'NO_DATA' : s.frequency === 'Q' ? 'quarterly: do not compare directly with daily prices' : s.frequency === 'M' ? 'monthly, released with lag' : '',
    });
  }
  return out;
}

export interface ContextRow {
  metric: string;
  current: number | null;
  units: string;
  checkpoint_1m: number | null;
  checkpoint_3m: number | null;
  checkpoint_6m: number | null;
  checkpoint_12m: number | null;
  checkpoint_3y: number | null;
  checkpoint_5y: number | null;
  checkpoint_10y: number | null;
  percentile_own_history: number | null;
  history_min: number | null;
  history_max: number | null;
  sample_count: number;
  history_start: string | null;
}

export function historicalContext(dates: string[], metrics: { name: string; units: string; values: (number | null)[] }[]): ContextRow[] {
  const n = dates.length - 1;
  const lags: [keyof ContextRow, number][] = [
    ['checkpoint_1m', 21],
    ['checkpoint_3m', 63],
    ['checkpoint_6m', 126],
    ['checkpoint_12m', 252],
    ['checkpoint_3y', 756],
    ['checkpoint_5y', 1260],
    ['checkpoint_10y', 2520],
  ];
  return metrics.map((m) => {
    const valid = m.values.filter(isNum);
    const cur = m.values[n] ?? null;
    const row: ContextRow = {
      metric: m.name,
      current: cur,
      units: m.units,
      checkpoint_1m: null,
      checkpoint_3m: null,
      checkpoint_6m: null,
      checkpoint_12m: null,
      checkpoint_3y: null,
      checkpoint_5y: null,
      checkpoint_10y: null,
      percentile_own_history: isNum(cur) ? percentileOf(valid, cur) : null,
      history_min: valid.length ? Math.min(...valid) : null,
      history_max: valid.length ? Math.max(...valid) : null,
      sample_count: valid.length,
      history_start: dates[m.values.findIndex(isNum)] ?? null,
    };
    for (const [k, lag] of lags) if (n - lag >= 0) (row as unknown as Record<string, number | null>)[k] = m.values[n - lag] ?? null;
    return row;
  });
}

export interface SeasonRow {
  month: number;
  n: number;
  median: number | null;
  mean: number | null;
  stdev: number | null;
  q25: number | null;
  q75: number | null;
  positive_share: number | null;
  sufficient_sample: boolean;
}

/** Descriptive monthly seasonality of a series; minimum 5 complete observations as guidance. No inference. */
export function seasonality(dates: string[], px: number[]): SeasonRow[] {
  const monthEnd = new Map<string, number>();
  dates.forEach((d, k) => monthEnd.set(d.slice(0, 7), px[k]!));
  const keys = [...monthEnd.keys()].sort();
  const lastKey = dates[dates.length - 1]?.slice(0, 7);
  const byMonth = new Map<number, number[]>();
  for (let k = 1; k < keys.length; k++) {
    if (keys[k] === lastKey) continue; // incomplete current month
    const r = monthEnd.get(keys[k]!)! / monthEnd.get(keys[k - 1]!)! - 1;
    const m = Number(keys[k]!.slice(5, 7));
    byMonth.set(m, [...(byMonth.get(m) ?? []), r]);
  }
  return Array.from({ length: 12 }, (_, k) => {
    const xs = byMonth.get(k + 1) ?? [];
    return {
      month: k + 1,
      n: xs.length,
      median: median(xs),
      mean: mean(xs),
      stdev: stdev(xs),
      q25: quantile(xs, 0.25),
      q75: quantile(xs, 0.75),
      positive_share: xs.length ? xs.filter((x) => x > 0).length / xs.length : null,
      sufficient_sample: xs.length >= 5,
    };
  });
}
