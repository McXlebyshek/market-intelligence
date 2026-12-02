import { describe, expect, it } from 'vitest';
import { fundamentalFeatures, ttm, valuation, yoy, quarterTable } from '../../src/analytics/fundamentals.js';
import type { Fact, FinancialPeriod } from '../../src/core/types.js';
import { durationClass, fiscalLabel, normalizeFacts, pitSelect } from '../../src/normalization/financials.js';

const f = (tag: string, start: string | null, end: string, value: number, accession: string, filed: string, form = '10-Q', unit = 'USD', taxonomy = 'us-gaap'): Fact => ({ cik: '1', taxonomy, tag, unit, start, end, value, accession, fy: null, fp: null, form, filed, frame: null });

describe('XBRL normalization', () => {
  const facts: Fact[] = [
    f('Revenues', '2024-01-01', '2024-03-31', 100, 'q1', '2024-05-01'),
    f('Revenues', '2024-01-01', '2024-06-30', 210, 'q2', '2024-08-01'), // YTD only
    f('Revenues', '2024-01-01', '2024-09-30', 330, 'q3', '2024-11-01'), // YTD only
    f('Revenues', '2024-01-01', '2024-12-31', 460, 'k', '2025-02-20', '10-K'),
    f('Revenues', '2024-01-01', '2024-12-31', 450, 'ka', '2025-07-15', '10-K/A'), // restatement
    f('Revenues', '2024-01-01', '2024-03-31', 999, 'bad', '2024-05-01', '10-Q', 'EUR'), // wrong unit
    f('EntityCommonStockSharesOutstanding', null, '2024-04-25', 1000, 'q1', '2024-05-01', '10-Q', 'shares', 'dei'),
  ];
  const norm = normalizeFacts('I', facts, '1231');
  it('derives discrete Q2/Q3/Q4 from YTD and FY', () => {
    const pit = pitSelect(norm.periods, '2025-03-31');
    const q = quarterTable(pit);
    expect(q.map((r) => [r.fiscal_period, r.values.revenue])).toEqual([
      ['Q1', 100],
      ['Q2', 110],
      ['Q3', 120],
      ['Q4', 130],
    ]);
    expect(norm.skippedUnits).toBe(1);
  });
  it('is point-in-time: restatement only after its filing date (next session)', () => {
    const before = pitSelect(norm.periods, '2025-07-15').filter((p) => p.metric === 'revenue' && p.fiscal_period === 'FY');
    expect(before[0]!.value).toBe(460);
    const after = pitSelect(norm.periods, '2025-07-16').filter((p) => p.metric === 'revenue' && p.fiscal_period === 'FY');
    expect(after[0]!.value).toBe(450);
    expect(after[0]!.quality).toBe('RESTATED');
    const q4After = pitSelect(norm.periods, '2025-07-16').find((p) => p.metric === 'revenue' && p.fiscal_period === 'Q4')!;
    expect(q4After.value).toBe(120); // 450 - 330, derived again from the amendment
  });
  it('facts are not usable on their filing day (conservative next session)', () => {
    expect(pitSelect(norm.periods, '2024-05-01').length).toBe(0);
    expect(pitSelect(norm.periods, '2024-05-02').length).toBeGreaterThan(0);
  });
  it('duration classes and 52/53-week fiscal labels', () => {
    expect(durationClass('2024-01-01', '2024-03-31')).toBe(3);
    expect(durationClass('2023-01-01', '2023-12-30')).toBe(12);
    expect(durationClass('2023-01-01', '2024-01-06')).toBe(12); // 53-week year
    expect(fiscalLabel('2024-01-02', 12)).toEqual({ fy: 2023, q: 4 });
    expect(fiscalLabel('2024-09-28', 6)).toEqual({ fy: 2025, q: 1 });
  });
});

const P = (metric: FinancialPeriod['metric'], fp: FinancialPeriod['fiscal_period'], end: string, value: number): FinancialPeriod => ({ issuer_id: 'I', fiscal_year: 0, fiscal_period: fp, period_start: null, period_end: end, metric, value, unit: 'USD', lineage: 't', accession: 'a', filed: end, available_at: end, quality: 'REPORTED' });

describe('fundamental features', () => {
  it('YoY only with positive denominator; EPS transition flagged', () => {
    expect(yoy(110, 100)).toBeCloseTo(0.1, 12);
    expect(yoy(1, -1)).toBeNull();
    expect(yoy(1, 0)).toBeNull();
    const ends = ['2023-03-31', '2023-06-30', '2023-09-30', '2023-12-31', '2024-03-31'];
    const pit = [...ends.map((e, i) => P('eps_diluted', `Q${(i % 4) + 1}` as 'Q1', e, i === 0 ? -0.5 : 0.1)), ...ends.map((e, i) => P('revenue', `Q${(i % 4) + 1}` as 'Q1', e, 100 + i * 10))];
    const ff = fundamentalFeatures(pit, '7372');
    expect(ff.eps_yoy).toBeNull();
    expect(ff.eps_transition).toBe('TO_PROFIT');
    expect(ff.eps_abs_change).toBeCloseTo(0.6, 12);
    expect(ff.reasons.eps_yoy).toBe('NOT_APPLICABLE');
    expect(ff.revenue_yoy).toBeCloseTo(140 / 100 - 1, 12);
  });
  it('TTM requires four contiguous quarters', () => {
    const q = quarterTable([P('revenue', 'Q1', '2023-03-31', 1), P('revenue', 'Q2', '2023-06-30', 2), P('revenue', 'Q4', '2023-12-31', 4), P('revenue', 'Q1', '2024-03-31', 5)]);
    expect(ttm(q, 'revenue')).toBeNull();
  });
  it('FCF = CFO - |capex|; missing component -> null; financials not applicable', () => {
    const ends = ['2023-03-31', '2023-06-30', '2023-09-30', '2023-12-31'];
    const base = ends.flatMap((e, i) => [P('cfo', `Q${i + 1}` as 'Q1', e, 50), P('capex', `Q${i + 1}` as 'Q1', e, 20), P('revenue', `Q${i + 1}` as 'Q1', e, 100)]);
    expect(fundamentalFeatures(base, '7372').fcf_ttm).toBe(120);
    expect(fundamentalFeatures(base.filter((p) => p.metric !== 'capex'), '7372').fcf_ttm).toBeNull();
    const bank = fundamentalFeatures(base, '6022');
    expect(bank.fcf_ttm).toBeNull();
    expect(bank.reasons.fcf_ttm).toBe('NOT_APPLICABLE');
  });
  it('valuation: P/E only for positive earnings, EV labelled proxy, missing shares -> null cap', () => {
    const ends = ['2023-03-31', '2023-06-30', '2023-09-30', '2023-12-31'];
    const pit = [...ends.flatMap((e, i) => [P('net_income', `Q${i + 1}` as 'Q1', e, -10), P('revenue', `Q${i + 1}` as 'Q1', e, 100)]), P('shares_outstanding', 'INSTANT', '2024-01-15', 10), P('cash', 'INSTANT', '2023-12-31', 5), P('debt', 'INSTANT', '2023-12-31', 15)];
    const v = valuation(20, fundamentalFeatures(pit, '7372'), null, 10);
    expect(v.market_cap).toBe(200);
    expect(v.pe_ttm).toBeNull();
    expect(v.reasons.pe_ttm).toBe('NOT_APPLICABLE');
    expect(v.ps_ttm).toBeCloseTo(0.5, 12);
    expect(v.ev).toBe(210);
    expect(v.ev_label).toBe('PROXY');
    expect(valuation(20, fundamentalFeatures(pit.filter((p) => p.metric !== 'shares_outstanding'), '7372'), null, null).market_cap).toBeNull();
  });
});
