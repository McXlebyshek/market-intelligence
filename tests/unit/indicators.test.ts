import { describe, expect, it } from 'vitest';
import { atrSeries, drawdownSeries, maxDrawdown, priceFeatures, realizedVol, relStrength, ret, rollingPriorExtreme, rvol, sma, trueRange, volumeRobustZ } from '../../src/analytics/indicators.js';
import type { Bar } from '../../src/core/types.js';
import { sessionsBetween } from '../../src/core/calendar.js';

const mk = (closes: number[], vol = 1000): Bar[] => {
  const d = sessionsBetween('2020-01-02', '2030-01-01');
  return closes.map((c, i) => ({ date: d[i]!, open: c, high: c * 1.01, low: c * 0.99, close: c, volume: vol }));
};

describe('feature primitives (hand-calculated goldens)', () => {
  it('returns and relative strength', () => {
    expect(ret([100, 110, 121], 2)).toBeCloseTo(0.21, 12);
    expect(ret([100, 110], 5)).toBeNull();
    expect(relStrength(0.21, 0.1)).toBeCloseTo(0.1, 12); // 1.21/1.10-1
    expect(relStrength(null, 0.1)).toBeNull();
  });
  it('SMA warmup', () => {
    expect(sma([1, 2, 3, 4], 3)).toEqual([null, null, 2, 3]);
  });
  it('true range and Wilder ATR', () => {
    const bars: Bar[] = [
      { date: 'a', open: 10, high: 11, low: 9, close: 10, volume: 1 },
      { date: 'b', open: 10, high: 12, low: 10, close: 11, volume: 1 },
      { date: 'c', open: 11, high: 11.5, low: 8, close: 9, volume: 1 },
      { date: 'd', open: 9, high: 10, low: 9, close: 9.5, volume: 1 },
    ];
    expect(trueRange(bars)).toEqual([2, 2, 3.5, 1]);
    const atr = atrSeries(bars, 2);
    // initial = mean(TR[1], TR[2]) = 2.75; next = (2.75*1 + 1)/2 = 1.875
    expect(atr).toEqual([null, null, 2.75, 1.875]);
  });
  it('RVOL and robust z (MAD=0 -> null)', () => {
    const v = [...new Array(20).fill(100), 300];
    expect(rvol(v, 20)).toBe(3);
    expect(volumeRobustZ([...new Array(60).fill(100), 500], 60)).toBeNull();
    const vv = Array.from({ length: 60 }, (_, i) => 100 + (i % 5) * 10);
    expect(volumeRobustZ([...vv, 1000], 60)!).toBeGreaterThan(5);
  });
  it('realized vol uses sample std of log returns annualized', () => {
    const c = [100, 101, 100, 101, 100];
    const lr = [Math.log(1.01), Math.log(100 / 101), Math.log(1.01), Math.log(100 / 101)];
    const m = lr.reduce((a, b) => a + b) / 4;
    const sd = Math.sqrt(lr.reduce((a, b) => a + (b - m) ** 2, 0) / 3);
    expect(realizedVol(c, 4)).toBeCloseTo(sd * Math.sqrt(252), 12);
  });
  it('drawdown', () => {
    expect(drawdownSeries([100, 120, 90, 130])).toEqual([0, 0, -0.25, 0]);
    expect(maxDrawdown([100, 120, 90, 130])).toBe(-0.25);
  });
  it('rolling prior extreme equals naive computation and excludes today', () => {
    const xs = Array.from({ length: 300 }, (_, i) => Math.sin(i / 7) * 10 + i * 0.01);
    const fast = rollingPriorExtreme(xs, 20, 'max');
    for (let k = 20; k < xs.length; k++) expect(fast[k]).toBe(Math.max(...xs.slice(k - 20, k)));
    expect(fast[19]).toBeNull();
    const lo = rollingPriorExtreme(xs, 20, 'min');
    for (let k = 20; k < xs.length; k += 13) expect(lo[k]).toBe(Math.min(...xs.slice(k - 20, k)));
  });
  it('priceFeatures: 52w distance excludes today for breakout, no NaN', () => {
    const closes = Array.from({ length: 300 }, (_, i) => 100 + i * 0.1);
    closes[299] = 200;
    const bars = mk(closes);
    const bench = new Map(bars.map((b) => [b.date, 100]));
    const f = priceFeatures(bars, bars.map((b) => b.close), bench);
    expect(f.new_52w_high).toBe(true);
    expect(f.dist_prior_252_high!).toBeGreaterThan(0);
    expect(f.rs_63).toBeCloseTo(f.ret_63!, 12); // flat benchmark
    for (const v of Object.values(f)) if (typeof v === 'number') expect(Number.isFinite(v)).toBe(true);
  });
  it('short history gives nulls, not zeros', () => {
    const f = priceFeatures(mk([10, 11, 12]), [10, 11, 12], null);
    expect(f.ret_252).toBeNull();
    expect(f.sma200).toBeNull();
    expect(f.rs_21).toBeNull();
    expect(f.history_sessions).toBe(3);
  });
});
