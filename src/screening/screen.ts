/**
 * Independent screens + optional composite score (navigation aid, never a probability or buy signal).
 * Percentile basis: MAIN branch (EMERGING ranked within the same basis but flagged).
 */
import type { Config } from '../core/config.js';
import { hashString, isNum, mean, percentileRanks } from '../core/math.js';
import type { CompanyRow } from './pipeline.js';

export const SCORE_COMPONENTS: Record<string, { feature: string; higher: boolean }[]> = {
  momentum: [
    { feature: 'price.ret_63', higher: true },
    { feature: 'price.ret_126', higher: true },
    { feature: 'price.ret_12_1', higher: true },
  ],
  fundamental: [
    { feature: 'fund.revenue_yoy', higher: true },
    { feature: 'fund.revenue_accel', higher: true },
    { feature: 'fund.operating_margin_change_yoy', higher: true },
    { feature: 'fund.eps_abs_change', higher: true },
  ],
  rs_trend: [
    { feature: 'price.rs_126', higher: true },
    { feature: 'price.rs_252', higher: true },
    { feature: 'price.dist_52w_high', higher: true },
    { feature: 'price.sma200_slope_20', higher: true },
  ],
  volume: [
    { feature: 'price.rvol20', higher: true },
    { feature: 'price.vol_robust_z60', higher: true },
  ],
  valuation: [
    { feature: 'val.ps_ttm', higher: false },
    { feature: 'val.fcf_yield', higher: true },
  ],
  liquidity_risk: [
    { feature: 'price.median_dollar_vol_20', higher: true },
    { feature: 'price.realized_vol_63', higher: false },
  ],
};

export function getF(r: CompanyRow, path: string): number | null {
  const [a, b] = path.split('.') as [string, string];
  const obj = (r as unknown as Record<string, Record<string, unknown> | null>)[a];
  const v = obj?.[b];
  return isNum(v) ? v : null;
}

export interface Scored {
  row: CompanyRow;
  sub: Record<string, number | null>;
  composite: number | null;
  coverage: number;
  slices: Set<string>;
  slice_ranks: Record<string, number>;
}

export function scoreUniverse(rows: CompanyRow[], cfg: Config): Scored[] {
  const basis = rows.filter((r) => r.branch === 'MAIN' || r.branch === 'EMERGING');
  const w = cfg.screening.weights;
  const totalW = Object.values(w).reduce((a, b) => a + b, 0);
  const comp: Record<string, (number | null)[]> = {};
  for (const comps of Object.values(SCORE_COMPONENTS)) for (const c of comps) comp[c.feature] = percentileRanks(basis.map((r) => getF(r, c.feature)), c.higher);
  return basis.map((row, k) => {
    const sub: Record<string, number | null> = {};
    let ws = 0;
    let acc = 0;
    for (const [name, comps] of Object.entries(SCORE_COMPONENTS)) {
      const vals = comps.map((c) => comp[c.feature]![k]).filter(isNum);
      sub[name] = vals.length ? mean(vals) : null;
      const wk = (w as Record<string, number>)[name] ?? 0;
      if (isNum(sub[name])) {
        ws += wk;
        acc += wk * sub[name]!;
      }
    }
    const coverage = totalW > 0 ? ws / totalW : 0;
    // composite = weighted mean of available sub-scores x coverage (penalty); null below min coverage
    const composite = coverage >= cfg.screening.min_weight_coverage && ws > 0 ? (acc / ws) * coverage : null;
    return { row, sub, composite, coverage, slices: new Set<string>(), slice_ranks: {} };
  });
}

type SliceDef = { id: string; label: string; filter: (s: Scored) => boolean; key: (s: Scored) => number | null; branches?: string[] };

export const SLICES: SliceDef[] = [
  {
    id: 'leaders',
    label: 'Current leaders',
    filter: (s) => s.row.branch === 'MAIN' && s.row.price?.above_sma200 === true && (s.row.price?.dist_52w_high ?? -1) > -0.25,
    key: (s) => mean([s.row.price?.rs_63, s.row.price?.rs_126, s.row.price?.rs_252].filter(isNum)) ?? null,
  },
  {
    id: 'emerging',
    label: 'Emerging leaders',
    filter: (s) => (s.row.price?.rs_accel_21 ?? -1) > 0 && (s.row.price?.rs_21 ?? -1) > 0,
    key: (s) => (s.row.price?.rs_accel_21 ?? 0) + (s.row.price?.rs_63 ?? 0),
  },
  {
    id: 'fundamental_acceleration',
    label: 'Fundamental acceleration',
    filter: (s) => s.row.branch === 'MAIN' && isNum(s.row.fund?.revenue_yoy) && isNum(s.sub.fundamental),
    key: (s) => s.sub.fundamental ?? null,
  },
  {
    id: 'volume_anomalies',
    label: 'Volume anomalies (up and down)',
    filter: (s) => (s.row.price?.rvol20 ?? 0) >= 1.5 || (s.row.price?.vol_robust_z60 ?? 0) >= 3,
    key: (s) => s.row.price?.vol_robust_z60 ?? s.row.price?.rvol20 ?? null,
  },
  {
    id: 'early_trends',
    label: 'Early trends',
    filter: (s) =>
      s.row.price?.above_sma50 === true && (s.row.price?.rs_accel_21 ?? -1) > 0 && (s.row.price?.extension_sma50_atr ?? 99) < 3 && (s.row.price?.compression_atr_20_60 ?? 9) < 1.1,
    key: (s) => s.row.price?.rs_accel_21 ?? null,
  },
  {
    id: 'potential_overheat',
    label: 'Potential overheat (contrast, not a sell signal)',
    filter: (s) =>
      (s.row.price?.extension_sma50_atr ?? 0) > 4 ||
      ((s.row.price?.ret_63 ?? 0) > 0.5 && (s.row.fund?.revenue_yoy ?? 0) < 0.2) ||
      (isNum(s.sub.valuation) && s.sub.valuation < 0.1 && (s.row.price?.ret_126 ?? 0) > 0.3),
    key: (s) => s.row.price?.extension_sma50_atr ?? null,
  },
  {
    id: 'turnarounds',
    label: 'Turnarounds',
    filter: (s) => (s.row.fund?.eps_transition === 'TO_PROFIT' || (s.row.fund?.operating_margin_change_yoy ?? 0) > 0.03) && (s.row.price?.rs_63 ?? -1) > 0,
    key: (s) => (s.row.fund?.operating_margin_change_yoy ?? 0) + (s.row.price?.rs_63 ?? 0),
  },
  {
    id: 'deterioration',
    label: 'Deterioration / risk',
    filter: (s) => (s.row.price?.rs_126 ?? 1) < 0 && s.row.price?.above_sma200 === false && ((s.row.fund?.revenue_yoy ?? 1) < 0 || s.row.price?.new_52w_low === true || (s.row.price?.drawdown_from_peak ?? 0) < -0.3),
    key: (s) => -(s.row.price?.rs_126 ?? 0),
  },
];

export interface ScreenResult {
  scored: Scored[];
  slices: Record<string, { label: string; members: string[]; eligible_count: number }>;
  sectorTop: Record<string, string[]>;
  excludedSample: string[];
  youngAndUnknown: CompanyRow[];
  candidates: CandidateEntry[];
  batches: string[][];
}

export interface CandidateEntry {
  symbol: string;
  instrument_id: string;
  issuer_id: string | null;
  slices: string[];
  slice_ranks: Record<string, number>;
  composite: number | null;
  sector: string;
  batch_id: string;
  alt_classes: string[];
  source: 'SCREEN' | 'SECTOR_TOP' | 'EXCLUDED_SAMPLE' | 'YOUNG_UNKNOWN' | 'USER_NOMINATED';
}

/** Deterministic tie-break: key desc, then symbol asc. */
function rankBy(xs: Scored[], key: (s: Scored) => number | null): Scored[] {
  return xs
    .filter((s) => isNum(key(s)))
    .sort((a, b) => key(b)! - key(a)! || a.row.symbol.localeCompare(b.row.symbol));
}

export function runScreens(rows: CompanyRow[], cfg: Config, nominated: string[] = []): ScreenResult {
  const scored = scoreUniverse(rows, cfg);
  const topN = cfg.screening.top_n_per_slice;
  const slices: ScreenResult['slices'] = {};
  for (const def of SLICES) {
    const elig = scored.filter(def.filter);
    const ranked = rankBy(elig, def.key);
    ranked.forEach((s, k) => (s.slice_ranks[def.id] = k + 1));
    const top = ranked.slice(0, topN);
    top.forEach((s) => s.slices.add(def.id));
    slices[def.id] = { label: def.label, members: top.map((s) => s.row.symbol), eligible_count: elig.length };
  }
  // sector top-N by composite
  const sectorTop: Record<string, string[]> = {};
  const sectors = [...new Set(scored.map((s) => s.row.sector))].sort();
  for (const sec of sectors) {
    const top = rankBy(
      scored.filter((s) => s.row.sector === sec && s.row.branch === 'MAIN'),
      (s) => s.composite,
    ).slice(0, cfg.screening.sector_top_n);
    top.forEach((s) => s.slices.add(`sector_top:${sec}`));
    sectorTop[sec] = top.map((s) => s.row.symbol);
  }
  const excluded = rows.filter((r) => r.branch === 'EXCLUDED');
  const excludedSample = [...excluded]
    .sort((a, b) => hashString(a.symbol) - hashString(b.symbol) || a.symbol.localeCompare(b.symbol))
    .slice(0, cfg.screening.excluded_sample)
    .map((r) => r.symbol);
  const youngAndUnknown = rows.filter((r) => r.branch === 'YOUNG' || r.branch === 'MISSING_DATA' || r.branch === 'EMERGING');

  // Union, dedupe by issuer (primary class), preserve membership
  const entries = new Map<string, CandidateEntry>();
  const add = (row: CompanyRow, slicesFor: string[], ranks: Record<string, number>, composite: number | null, source: CandidateEntry['source']) => {
    // classes of the same issuer are deduplicated; preferred/warrants/units of that issuer stay separate rows
    const key = row.issuer_id && ['COMMON', 'ADR', 'REIT'].includes(row.type) ? row.issuer_id : row.instrument_id;
    const existing = entries.get(key);
    if (existing) {
      for (const s of slicesFor) if (!existing.slices.includes(s)) existing.slices.push(s);
      Object.assign(existing.slice_ranks, ranks);
      if (!row.primary_class && !existing.alt_classes.includes(row.symbol)) existing.alt_classes.push(row.symbol);
      return;
    }
    entries.set(key, {
      symbol: row.symbol,
      instrument_id: row.instrument_id,
      issuer_id: row.issuer_id,
      slices: [...slicesFor],
      slice_ranks: { ...ranks },
      composite,
      sector: row.sector,
      batch_id: '',
      alt_classes: row.issuer_classes.filter((c) => c !== row.symbol),
      source,
    });
  };
  // primary classes first so the representative symbol is the most liquid class
  const ordered = [...scored].sort((a, b) => Number(b.row.primary_class) - Number(a.row.primary_class));
  for (const s of ordered) if (s.slices.size) add(s.row, [...s.slices], s.slice_ranks, s.composite, [...s.slices].every((x) => x.startsWith('sector_top')) ? 'SECTOR_TOP' : 'SCREEN');
  for (const r of youngAndUnknown) add(r, [`branch:${r.branch}`], {}, null, 'YOUNG_UNKNOWN');
  for (const sym of excludedSample) {
    const r = rows.find((x) => x.symbol === sym)!;
    add(r, ['excluded_sample'], {}, null, 'EXCLUDED_SAMPLE');
  }
  for (const sym of nominated) {
    const r = rows.find((x) => x.symbol === sym.toUpperCase());
    if (r) add(r, ['user_nominated'], {}, null, 'USER_NOMINATED');
  }
  // Order: screened by number of slices then composite; then others. Deterministic.
  let list = [...entries.values()].sort(
    (a, b) =>
      Number(a.source === 'EXCLUDED_SAMPLE') - Number(b.source === 'EXCLUDED_SAMPLE') ||
      Number(a.source === 'YOUNG_UNKNOWN') - Number(b.source === 'YOUNG_UNKNOWN') ||
      b.slices.length - a.slices.length ||
      (b.composite ?? -1) - (a.composite ?? -1) ||
      a.symbol.localeCompare(b.symbol),
  );
  list = list.map((e) => ({ ...e }));
  const size = cfg.screening.batch_size;
  const batches: string[][] = [];
  list.forEach((e, k) => {
    const b = Math.floor(k / size);
    e.batch_id = `batch_${String(b + 1).padStart(3, '0')}`;
    (batches[b] ??= []).push(e.symbol);
  });
  return { scored, slices, sectorTop, excludedSample, youngAndUnknown, candidates: list, batches };
}
