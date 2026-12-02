/** Fundamental features from point-in-time discrete periods. Unknowns stay null with reasons. */
import { isNum } from '../core/math.js';
import type { FinancialPeriod, Metric, NullReason } from '../core/types.js';

export interface QuarterRow {
  period_end: string;
  fiscal_period: string;
  values: Partial<Record<Metric, number>>;
  available_at: string;
}

export interface FundamentalFeatures {
  last_period_end: string | null;
  last_filed_available: string | null;
  quarters_available: number;
  revenue_q: number | null;
  revenue_yoy: number | null;
  revenue_yoy_prev: number | null;
  revenue_accel: number | null;
  revenue_ttm: number | null;
  eps_q: number | null;
  eps_yoy: number | null;
  eps_abs_change: number | null;
  eps_transition: 'TO_PROFIT' | 'TO_LOSS' | 'STILL_LOSS' | 'PROFIT' | null;
  eps_ttm: number | null;
  net_income_ttm: number | null;
  gross_margin_ttm: number | null;
  operating_margin_ttm: number | null;
  operating_margin_change_yoy: number | null;
  net_margin_ttm: number | null;
  cfo_ttm: number | null;
  capex_ttm: number | null;
  fcf_ttm: number | null;
  fcf_margin_ttm: number | null;
  cash: number | null;
  debt: number | null;
  net_debt: number | null;
  shares_outstanding: number | null;
  shares_as_of: string | null;
  dilution_yoy: number | null;
  equity: number | null;
  reasons: Record<string, NullReason>;
  is_finance_like: boolean;
}

/** Discrete quarters (Q1..Q4) sorted by period_end, one row per quarter end, PIT-selected input expected. */
export function quarterTable(pit: FinancialPeriod[]): QuarterRow[] {
  const rows = new Map<string, QuarterRow>();
  for (const p of pit) {
    if (!/^Q[1-4]$/.test(p.fiscal_period)) continue;
    const r = rows.get(p.period_end) ?? { period_end: p.period_end, fiscal_period: p.fiscal_period, values: {}, available_at: p.available_at };
    r.values[p.metric] = p.value;
    if (p.available_at > r.available_at) r.available_at = p.available_at;
    rows.set(p.period_end, r);
  }
  return [...rows.values()].sort((a, b) => a.period_end.localeCompare(b.period_end));
}

export function annualTable(pit: FinancialPeriod[]): QuarterRow[] {
  const rows = new Map<string, QuarterRow>();
  for (const p of pit) {
    if (p.fiscal_period !== 'FY') continue;
    const r = rows.get(p.period_end) ?? { period_end: p.period_end, fiscal_period: 'FY', values: {}, available_at: p.available_at };
    r.values[p.metric] = p.value;
    rows.set(p.period_end, r);
  }
  return [...rows.values()].sort((a, b) => a.period_end.localeCompare(b.period_end));
}

function daysBetween(a: string, b: string): number {
  return (new Date(b).getTime() - new Date(a).getTime()) / 86400000;
}

/** Sum of last four consecutive non-overlapping quarters; null if any is missing or not contiguous. */
export function ttm(q: QuarterRow[], metric: Metric, endIdx = q.length - 1): number | null {
  if (endIdx < 3) return null;
  let s = 0;
  for (let k = endIdx - 3; k <= endIdx; k++) {
    const v = q[k]!.values[metric];
    if (!isNum(v)) return null;
    if (k > endIdx - 3) {
      const gap = daysBetween(q[k - 1]!.period_end, q[k]!.period_end);
      if (gap < 75 || gap > 105) return null;
    }
    s += v;
  }
  return s;
}

/** Same quarter one year earlier (period_end 350-380 days before). */
function yearAgoIdx(q: QuarterRow[], idx: number): number | null {
  for (let k = idx - 1; k >= 0; k--) {
    const d = daysBetween(q[k]!.period_end, q[idx]!.period_end);
    if (d >= 350 && d <= 380) return k;
    if (d > 380) break;
  }
  return null;
}

/** YoY growth only when the denominator is positive; otherwise null (use absolute change + transition flag). */
export function yoy(cur: number | null | undefined, prev: number | null | undefined): number | null {
  if (!isNum(cur) || !isNum(prev) || prev <= 0) return null;
  return cur / prev - 1;
}

export function fundamentalFeatures(pit: FinancialPeriod[], sic: string | null): FundamentalFeatures {
  const reasons: Record<string, NullReason> = {};
  const q = quarterTable(pit);
  const i = q.length - 1;
  const instants = pit.filter((p) => p.fiscal_period === 'INSTANT');
  const latestInstant = (m: Metric) => {
    const xs = instants.filter((p) => p.metric === m);
    return xs.length ? xs[xs.length - 1]! : null;
  };
  const finance = !!sic && Number(sic) >= 6000 && Number(sic) <= 6799;
  const out: FundamentalFeatures = {
    last_period_end: q[i]?.period_end ?? null,
    last_filed_available: q[i]?.available_at ?? null,
    quarters_available: q.length,
    revenue_q: null,
    revenue_yoy: null,
    revenue_yoy_prev: null,
    revenue_accel: null,
    revenue_ttm: null,
    eps_q: null,
    eps_yoy: null,
    eps_abs_change: null,
    eps_transition: null,
    eps_ttm: null,
    net_income_ttm: null,
    gross_margin_ttm: null,
    operating_margin_ttm: null,
    operating_margin_change_yoy: null,
    net_margin_ttm: null,
    cfo_ttm: null,
    capex_ttm: null,
    fcf_ttm: null,
    fcf_margin_ttm: null,
    cash: latestInstant('cash')?.value ?? null,
    debt: latestInstant('debt')?.value ?? null,
    net_debt: null,
    shares_outstanding: latestInstant('shares_outstanding')?.value ?? null,
    shares_as_of: latestInstant('shares_outstanding')?.period_end ?? null,
    dilution_yoy: null,
    equity: latestInstant('equity')?.value ?? null,
    reasons,
    is_finance_like: finance,
  };
  if (q.length === 0) {
    reasons.revenue_yoy = 'MISSING';
    reasons.eps_yoy = 'MISSING';
    return out;
  }
  const cur = q[i]!;
  const ya = yearAgoIdx(q, i);
  out.revenue_q = cur.values.revenue ?? null;
  out.eps_q = cur.values.eps_diluted ?? null;
  if (ya !== null) {
    out.revenue_yoy = yoy(cur.values.revenue, q[ya]!.values.revenue);
    const e0 = q[ya]!.values.eps_diluted;
    const e1 = cur.values.eps_diluted;
    out.eps_yoy = yoy(e1, e0);
    if (isNum(e0) && isNum(e1)) {
      out.eps_abs_change = e1 - e0;
      out.eps_transition = e0 <= 0 && e1 > 0 ? 'TO_PROFIT' : e0 > 0 && e1 <= 0 ? 'TO_LOSS' : e0 <= 0 && e1 <= 0 ? 'STILL_LOSS' : 'PROFIT';
      if (out.eps_yoy === null) reasons.eps_yoy = 'NOT_APPLICABLE';
    }
    const pya = i - 1 >= 0 ? yearAgoIdx(q, i - 1) : null;
    if (pya !== null) out.revenue_yoy_prev = yoy(q[i - 1]!.values.revenue, q[pya]!.values.revenue);
    if (isNum(out.revenue_yoy) && isNum(out.revenue_yoy_prev)) out.revenue_accel = out.revenue_yoy - out.revenue_yoy_prev;
  } else {
    reasons.revenue_yoy = 'INSUFFICIENT_HISTORY';
    reasons.eps_yoy = 'INSUFFICIENT_HISTORY';
  }
  out.revenue_ttm = ttm(q, 'revenue');
  out.net_income_ttm = ttm(q, 'net_income');
  out.eps_ttm = ttm(q, 'eps_diluted');
  out.cfo_ttm = ttm(q, 'cfo');
  out.capex_ttm = ttm(q, 'capex');
  const gp = ttm(q, 'gross_profit');
  const op = ttm(q, 'operating_income');
  const rev = out.revenue_ttm;
  if (isNum(rev) && rev > 0) {
    out.gross_margin_ttm = isNum(gp) ? gp / rev : null;
    out.operating_margin_ttm = isNum(op) ? op / rev : null;
    out.net_margin_ttm = isNum(out.net_income_ttm) ? out.net_income_ttm / rev : null;
    if (ya !== null && ya >= 3) {
      const opPrev = ttm(q, 'operating_income', ya);
      const revPrev = ttm(q, 'revenue', ya);
      if (isNum(opPrev) && isNum(revPrev) && revPrev > 0 && isNum(out.operating_margin_ttm)) out.operating_margin_change_yoy = out.operating_margin_ttm - opPrev / revPrev;
    }
  } else if (rev === 0) {
    reasons.gross_margin_ttm = 'NOT_APPLICABLE';
  }
  // FCF = CFO - capex (capex reported as positive cash payment). Missing component -> null.
  if (isNum(out.cfo_ttm) && isNum(out.capex_ttm)) {
    out.fcf_ttm = out.cfo_ttm - Math.abs(out.capex_ttm);
    if (isNum(rev) && rev > 0) out.fcf_margin_ttm = out.fcf_ttm / rev;
  } else reasons.fcf_ttm = 'MISSING';
  if (finance) {
    reasons.fcf_ttm = 'NOT_APPLICABLE';
    out.fcf_ttm = null;
    out.fcf_margin_ttm = null;
  }
  if (isNum(out.debt) && isNum(out.cash) && !finance) out.net_debt = out.debt - out.cash;
  else if (finance) reasons.net_debt = 'NOT_APPLICABLE';
  // Dilution: shares outstanding YoY (point-in-time instants ~1y apart)
  const sh = instants.filter((p) => p.metric === 'shares_outstanding');
  if (sh.length >= 2) {
    const last = sh[sh.length - 1]!;
    const prior = [...sh].reverse().find((p) => {
      const d = daysBetween(p.period_end, last.period_end);
      return d >= 330 && d <= 400;
    });
    if (prior && prior.value > 0) out.dilution_yoy = last.value / prior.value - 1;
  }
  return out;
}

export interface Valuation {
  market_cap: number | null;
  market_cap_basis: string;
  pe_ttm: number | null;
  ps_ttm: number | null;
  ev: number | null;
  ev_label: 'PROXY' | null;
  ev_sales: number | null;
  fcf_yield: number | null;
  reasons: Record<string, NullReason>;
}

/** Market cap from raw close x shares outstanding known at the time. EV is a proxy (cap + debt - cash). */
export function valuation(rawClose: number | null, f: FundamentalFeatures, sharesOverride: number | null, staleDays: number | null): Valuation {
  const reasons: Record<string, NullReason> = {};
  const shares = sharesOverride ?? f.shares_outstanding;
  const cap = isNum(rawClose) && isNum(shares) && shares > 0 ? rawClose * shares : null;
  if (cap === null) reasons.market_cap = 'MISSING';
  const basis = cap === null ? 'unknown' : `raw close x shares_outstanding(${f.shares_as_of ?? '?'})${staleDays !== null && staleDays > 120 ? ' STALE_SHARES' : ''}`;
  const pe = cap !== null && isNum(f.net_income_ttm) && f.net_income_ttm > 0 ? cap / f.net_income_ttm : null;
  if (pe === null && isNum(f.net_income_ttm) && f.net_income_ttm <= 0) reasons.pe_ttm = 'NOT_APPLICABLE';
  const ps = cap !== null && isNum(f.revenue_ttm) && f.revenue_ttm > 0 ? cap / f.revenue_ttm : null;
  const ev = cap !== null && !f.is_finance_like && isNum(f.debt) && isNum(f.cash) ? cap + f.debt - f.cash : null;
  if (f.is_finance_like) reasons.ev = 'NOT_APPLICABLE';
  return {
    market_cap: cap,
    market_cap_basis: basis,
    pe_ttm: pe,
    ps_ttm: ps,
    ev,
    ev_label: ev !== null ? 'PROXY' : null,
    ev_sales: ev !== null && isNum(f.revenue_ttm) && f.revenue_ttm > 0 ? ev / f.revenue_ttm : null,
    fcf_yield: cap !== null && isNum(f.fcf_ttm) ? f.fcf_ttm / cap : null,
    reasons,
  };
}
