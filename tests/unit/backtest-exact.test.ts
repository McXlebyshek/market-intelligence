import { describe, expect, it } from 'vitest';
import { prepare, runBacktest, type BtParams } from '../../src/backtest/engine.js';
import { atrSeries } from '../../src/analytics/indicators.js';
import { adjustSeries } from '../../src/normalization/prices.js';
import { loadConfig } from '../../src/core/config.js';
import { sessionsBetween } from '../../src/core/calendar.js';
import type { Bar } from '../../src/core/types.js';
import type { CompanyRow } from '../../src/screening/pipeline.js';

const cfg = loadConfig({ profile: 'offline' });
const dates = sessionsBetween('2021-01-04', '2022-12-30');

function scenario(after: [number, number, number, number][]): Bar[] {
  const hlc: [number, number, number, number][] = []; // open, high, low, close
  for (let i = 0; i < 45; i++) hlc.push([100 + i * 0.4, 100 + i * 0.4 + 0.5, 100 + i * 0.4 - 0.5, 100 + i * 0.4]);
  hlc.push([117.6, 120, 116, 118], [118, 119, 113, 114], [114, 118, 110, 111], [111, 117, 111, 115], [115, 118, 112, 116], [116, 118.5, 113, 117]);
  for (let i = 0; i < 4; i++) hlc.push([117, 118, 112, 115]);
  hlc.push([115, 123.5, 116, 123]); // breakout close at idx 55
  hlc.push(...after);
  return hlc.map(([o, h, l, c], i) => ({ date: dates[i]!, open: o, high: h, low: l, close: c, volume: 1000 }));
}

function row(bars: Bar[]): CompanyRow {
  const s = adjustSeries(bars, [], bars[bars.length - 1]!.date, '2100-01-01T00:00:00Z', false);
  return { instrument_id: 'X', symbol: 'TST', series: s, reasons: [], primary_class: true } as unknown as CompanyRow;
}

const prm = (b: Bar[]): BtParams => ({ from: b[50]!.date, to: b[b.length - 1]!.date, initialCash: 100000, maxPositions: 5, riskPerTrade: 0.005, slippageBps: 10, fees: { per_share: 0.005, min_per_order: 1, max_pct_of_trade: 0.01 }, executionDelay: 0, maxExtensionAtr: 5, delistingHaircut: 0.3, minPrice: 5, requireVolume: false });

describe('backtest exact P&L', () => {
  it('next-open entry, gap through stop exits at the open with slippage and fees', () => {
    const b = scenario([
      [123.5, 124.5, 122.5, 124],
      [104, 105, 100, 101], // gaps below the stop (~110 - buffer)
    ]);
    const atr = atrSeries(b, 14)[55]!;
    const stop = 110 - cfg.strategies.darvas.stop_buffer_atr * atr;
    const entry = 123.5 * 1.001;
    const qty = Math.floor(Math.min((100000 * 0.005) / (entry - stop), 100000 / entry));
    const r = runBacktest(prepare([row(b)], cfg), b.map((x) => x.date), prm(b));
    expect(r.trades.length).toBe(1);
    const t = r.trades[0]!;
    expect(t.signal_date).toBe(b[55]!.date);
    expect(t.entry_date).toBe(b[56]!.date);
    expect(t.entry_price).toBeCloseTo(entry, 10);
    expect(t.initial_stop).toBeCloseTo(stop, 10);
    expect(t.qty).toBe(qty);
    expect(t.exit_reason).toBe('GAP_THROUGH_STOP');
    const exit = 104 * 0.999;
    expect(t.exit_price).toBeCloseTo(exit, 10);
    const fees = Math.max(1, qty * 0.005) * 2;
    expect(t.pnl).toBeCloseTo(qty * (exit - entry) - fees, 8);
    expect(r.equity[r.equity.length - 1]).toBeCloseTo(100000 + t.pnl!, 6);
  });
  it('intraday touch exits at the stop; gap beyond max extension is skipped', () => {
    const b = scenario([
      [123.5, 124.5, 122.5, 124],
      [118, 119, 105, 108], // opens above stop, trades through it
    ]);
    const r = runBacktest(prepare([row(b)], cfg), b.map((x) => x.date), prm(b));
    const stop = 110 - cfg.strategies.darvas.stop_buffer_atr * atrSeries(b, 14)[55]!;
    expect(r.trades[0]!.exit_reason).toBe('STOP');
    expect(r.trades[0]!.exit_price).toBeCloseTo(stop * 0.999, 10);
    const gap = scenario([[140, 141, 139, 140]]);
    const g = runBacktest(prepare([row(gap)], cfg), gap.map((x) => x.date), { ...prm(gap), maxExtensionAtr: 1 });
    expect(g.trades.length).toBe(0);
    expect(g.skipped[0]!.reason).toBe('GAP_BEYOND_MAX_EXTENSION');
  });
});
