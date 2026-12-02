import { describe, expect, it } from 'vitest';
import { adjustSeries, aggregate, validateBars } from '../../src/normalization/prices.js';
import { eligibility } from '../../src/universe/eligibility.js';
import { loadConfig } from '../../src/core/config.js';
import type { Bar, CorporateAction } from '../../src/core/types.js';
import { sessionsBetween } from '../../src/core/calendar.js';

const days = sessionsBetween('2024-01-02', '2024-03-01');
const raw: Bar[] = days.map((d, i) => {
  const px = i < 10 ? 100 + i : (100 + i) / 2; // 2-for-1 split at index 10
  return { date: d, open: px, high: px * 1.01, low: px * 0.99, close: px, volume: i < 10 ? 1000 : 2000 };
});
const split: CorporateAction = { instrument_id: 'X', type: 'SPLIT', effective_date: days[10]!, announced_at: null, factor: 2, cash: null, source: 't', available_at: `${days[0]}T00:00:00Z`, details: null };

describe('corporate action adjustment', () => {
  it('split-adjusts history; returns are split-invariant', () => {
    const s = adjustSeries(raw, [split], days[days.length - 1]!, '2030-01-01T00:00:00Z', false);
    expect(s.adj[0]!.close).toBe(50);
    expect(s.adj[0]!.volume).toBe(2000);
    expect(s.adj[10]!.close).toBe(55);
    const r = s.adj[10]!.close / s.adj[9]!.close - 1;
    expect(r).toBeCloseTo(110 / 109 - 1, 12);
    expect(s.raw[0]!.close).toBe(100); // raw kept for ledger
    expect(s.returnBasis).toBe('PRICE_RETURN');
  });
  it('does not apply a split effective after as_of (no look-ahead)', () => {
    const s = adjustSeries(raw, [split], days[5]!, '2030-01-01T00:00:00Z', false);
    expect(s.adj[0]!.close).toBe(100);
    expect(s.splitsApplied).toEqual([]);
  });
  it('does not apply an action not yet available at cutoff', () => {
    const late = { ...split, available_at: '2031-01-01T00:00:00Z' };
    expect(adjustSeries(raw, [late], days[20]!, '2030-01-01T00:00:00Z', false).splitsApplied).toEqual([]);
  });
  it('total-return index includes dividends', () => {
    const flat = days.slice(0, 3).map((d) => ({ date: d, open: 10, high: 10, low: 10, close: 10, volume: 1 }));
    const div: CorporateAction = { ...split, type: 'CASH_DIVIDEND', factor: null, cash: 1, effective_date: days[1]! };
    const s = adjustSeries(flat, [div], days[2]!, '2030-01-01T00:00:00Z', true);
    expect(s.tr).toEqual([10, 11, 11]);
    expect(s.returnBasis).toBe('TOTAL_RETURN');
  });
  it('validates bars and aggregates weeks/months', () => {
    const v = validateBars([raw[0]!, { ...raw[1]!, high: 1 }, raw[0]!, { ...raw[2]!, close: Number.NaN }]);
    expect(v.valid.length).toBe(1);
    expect(v.rejected.map((r) => r.reason)).toEqual(['OHLC_INCONSISTENT', 'DUPLICATE_OR_UNORDERED', 'NON_FINITE']);
    const m = aggregate(raw, 'M');
    expect(m.map((x) => x.period)).toEqual(['2024-01', '2024-02', '2024-03']);
    expect(m[0]!.open).toBe(raw[0]!.open);
  });
});

describe('eligibility', () => {
  const u = loadConfig({ profile: 'offline' }).universe;
  const base = { type: 'COMMON' as const, exchange: 'NYSE', inactive_date: null, last_bar_date: '2026-11-30', history_sessions: 600, last_close_raw: 50, median_dollar_vol_20: 2e7, market_cap: 5e9, is_benchmark: false };
  it('branches with reasons, nothing silently dropped', () => {
    expect(eligibility(base, '2026-11-30', u).branch).toBe('MAIN');
    expect(eligibility({ ...base, type: 'WARRANT' }, '2026-11-30', u)).toMatchObject({ branch: 'EXCLUDED', reasons: ['TYPE_WARRANT'] });
    expect(eligibility({ ...base, last_close_raw: 3 }, '2026-11-30', u).reasons).toContain('PRICE_BELOW_MIN');
    expect(eligibility({ ...base, history_sessions: 100 }, '2026-11-30', u).branch).toBe('EMERGING');
    expect(eligibility({ ...base, history_sessions: 30 }, '2026-11-30', u).branch).toBe('YOUNG');
    expect(eligibility({ ...base, market_cap: null }, '2026-11-30', u)).toMatchObject({ branch: 'MISSING_DATA', flags: ['MARKET_CAP_MISSING'] });
    expect(eligibility({ ...base, last_bar_date: '2026-11-10' }, '2026-11-30', u).reasons[0]).toMatch(/^STALE_PRICE/);
    expect(eligibility({ ...base, inactive_date: '2025-01-01' }, '2026-11-30', u).reasons).toEqual(['DELISTED_INACTIVE']);
    expect(eligibility({ ...base, type: 'ETF' }, '2026-11-30', u).branch).toBe('BENCHMARK');
    expect(eligibility({ ...base, exchange: 'OTC' }, '2026-11-30', u).branch).toBe('EXCLUDED');
  });
});
