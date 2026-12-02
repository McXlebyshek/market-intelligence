/** Historical PIT valuation at month-ends: what was knowable then (price then x shares known then / TTM known then). */
import { isNum, percentileOf } from '../core/math.js';
import { pitSelect } from '../normalization/financials.js';
import type { CompanyRow } from '../screening/pipeline.js';
import { fundamentalFeatures, valuation } from './fundamentals.js';

export interface ValuationPoint {
  date: string;
  close_raw: number;
  market_cap: number | null;
  ps_ttm: number | null;
  pe_ttm: number | null;
  ev_sales_proxy: number | null;
  fcf_yield: number | null;
  revenue_ttm: number | null;
  revenue_yoy: number | null;
  fundamentals_period_end: string | null;
}

export function valuationHistory(row: CompanyRow, years = 10): ValuationPoint[] {
  const s = row.series;
  if (!s || !row.issuer_id) return [];
  const out: ValuationPoint[] = [];
  const allPit = row.pit;
  const start = s.dates.length ? `${Number(s.dates[s.dates.length - 1]!.slice(0, 4)) - years}${s.dates[s.dates.length - 1]!.slice(4)}` : '';
  for (let k = 0; k < s.dates.length; k++) {
    const d = s.dates[k]!;
    const isMonthEnd = k === s.dates.length - 1 || s.dates[k + 1]!.slice(0, 7) !== d.slice(0, 7);
    if (!isMonthEnd || d < start) continue;
    const pit = pitSelect(allPit, d);
    if (!pit.length) continue;
    const f = fundamentalFeatures(pit, row.sic);
    const v = valuation(s.raw[k]!.close, f, null, null);
    out.push({
      date: d,
      close_raw: s.raw[k]!.close,
      market_cap: v.market_cap,
      ps_ttm: v.ps_ttm,
      pe_ttm: v.pe_ttm,
      ev_sales_proxy: v.ev_sales,
      fcf_yield: v.fcf_yield,
      revenue_ttm: f.revenue_ttm,
      revenue_yoy: f.revenue_yoy,
      fundamentals_period_end: f.last_period_end,
    });
  }
  return out;
}

export function valuationPercentiles(hist: ValuationPoint[]): { ps_pct: number | null; pe_pct: number | null; samples_ps: number; samples_pe: number } {
  const last = hist[hist.length - 1];
  const ps = hist.map((h) => h.ps_ttm).filter(isNum);
  const pe = hist.map((h) => h.pe_ttm).filter(isNum);
  return {
    ps_pct: last && isNum(last.ps_ttm) && ps.length >= 12 ? percentileOf(ps, last.ps_ttm) : null,
    pe_pct: last && isNum(last.pe_ttm) && pe.length >= 12 ? percentileOf(pe, last.pe_ttm) : null,
    samples_ps: ps.length,
    samples_pe: pe.length,
  };
}
