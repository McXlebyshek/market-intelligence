import { describe, expect, it } from 'vitest';
import { evaluateDarvas, runDarvas, type DarvasParams } from '../../src/strategies/darvas.js';
import { evaluate52wHigh, evaluateStage, swings } from '../../src/strategies/others.js';
import { evaluateAll } from '../../src/strategies/index.js';
import { priceFeatures } from '../../src/analytics/indicators.js';
import { loadConfig } from '../../src/core/config.js';
import type { Bar } from '../../src/core/types.js';
import { sessionsBetween } from '../../src/core/calendar.js';
import type { StrategyInput } from '../../src/strategies/types.js';

const cfg = loadConfig({ profile: 'offline' });
const P: DarvasParams = { ...cfg.strategies.darvas };
const dates = sessionsBetween('2020-01-02', '2030-12-31');

/** Build bars from explicit (high, low, close) triples; open = previous close. */
function bars(hlc: [number, number, number][], vol: number[] = []): Bar[] {
  return hlc.map(([h, l, c], i) => ({ date: dates[i]!, open: i ? hlc[i - 1]![2] : c, high: h, low: l, close: c, volume: vol[i] ?? 1000 }));
}

/** 45 rising bars, new high at 45 (=U 120), 3 lower highs, floor 110 then 3 higher lows, range, breakout. */
function boxPattern(breakoutClose: number, extra: [number, number, number][] = []): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (let i = 0; i < 45; i++) out.push([100 + i * 0.4 + 0.5, 100 + i * 0.4 - 0.5, 100 + i * 0.4]);
  out.push([120, 116, 118]); // ceiling candidate
  out.push([119, 113, 114]);
  out.push([118, 110, 111]); // floor
  out.push([117, 111, 115]);
  out.push([118, 112, 116]);
  out.push([118.5, 113, 117]); // bottom confirmed here (3 sessions without lower low)
  for (let i = 0; i < 4; i++) out.push([118, 112, 115]);
  out.push([breakoutClose + 0.5, 116, breakoutClose]);
  return [...out, ...extra];
}

describe('Darvas state machine', () => {
  it('confirms ceiling and floor, then breakout on a closing basis', () => {
    const b = bars(boxPattern(123), [...new Array(55).fill(1000), 4000]);
    const t = runDarvas(b, P);
    const box = t.boxes.find((x) => x.top === 120)!;
    expect(box).toBeDefined();
    expect(box.bottom).toBe(110);
    expect(box.top_date).toBe(dates[45]);
    expect(box.confirmed_date).toBe(dates[50]); // first session it is known
    const ev = t.events.find((e) => e.type === 'BREAKOUT')!;
    expect(ev.idx).toBe(55);
    expect(ev.volume_confirmed).toBe(true);
    const r = evaluateDarvas(input(b));
    expect(r.status).toBe('TRIGGERED');
    expect(r.support).toBe(110);
    expect(r.initial_stop_candidates[0]!.method).toBe('box_bottom_minus_buffer');
    expect(r.initial_stop_candidates[0]!.price).toBeLessThan(110);
  });
  it('no breakout when the close stays below U + buffer (intraday poke only)', () => {
    const b = bars(boxPattern(119.9));
    const t = runDarvas(b, P);
    expect(t.events.filter((e) => e.type === 'BREAKOUT')).toEqual([]);
    expect(evaluateDarvas(input(b)).status).toBe('READY');
  });
  it('a higher high before floor confirmation cancels the unfinished box', () => {
    const hlc = boxPattern(123).slice(0, 48); // up to the floor bar
    hlc.push([121, 112, 120]); // higher high before floor confirmed
    const t = runDarvas(bars(hlc), P);
    expect(t.boxes.some((x) => x.top === 120)).toBe(false);
    expect(t.pending?.top).toBe(121);
  });
  it('NO LOOK-AHEAD: events on a truncated series equal the prefix of the full run', () => {
    const b = bars(boxPattern(123, [[124, 118, 119], [120, 114, 115], [119, 113, 114]]));
    const full = runDarvas(b, P);
    for (let end = 40; end < b.length; end++) {
      const part = runDarvas(b.slice(0, end + 1), P);
      expect(part.events).toEqual(full.events.filter((e) => e.idx <= end).map((e) => ({ ...e, box: part.events.find((x) => x.idx === e.idx)?.box ?? e.box })));
      expect(part.boxes.map((x) => [x.top, x.bottom, x.confirmed_idx])).toEqual(full.boxes.filter((x) => x.confirmed_idx <= end).map((x) => [x.top, x.bottom, x.confirmed_idx]));
    }
  });
  it('failed breakout when the close falls back into the box', () => {
    const b = bars(boxPattern(123, [[121, 117, 118]]));
    const t = runDarvas(b, P);
    expect(t.events.map((e) => e.type)).toContain('FAILED_BREAKOUT');
    expect(evaluateDarvas(input(b)).status).toBe('FAILED');
  });
  it('too deep box is archived, not traded', () => {
    const t = runDarvas(bars(boxPattern(123)), { ...P, max_depth: 0.05 });
    expect(t.boxes.find((x) => x.top === 120)?.outcome).toBe('TOO_DEEP');
    expect(t.events.filter((e) => e.type === 'BREAKOUT')).toEqual([]);
  });
  it('insufficient data', () => {
    expect(evaluateDarvas(input(bars(boxPattern(123).slice(0, 20)))).status).toBe('INSUFFICIENT_DATA');
  });
  it('split invariance: scaling all prices does not change statuses', () => {
    const b = bars(boxPattern(123), [...new Array(55).fill(1000), 4000]);
    const scaled = b.map((x) => ({ ...x, open: x.open / 2, high: x.high / 2, low: x.low / 2, close: x.close / 2, volume: x.volume * 2 }));
    expect(evaluateDarvas(input(scaled)).status).toBe(evaluateDarvas(input(b)).status);
    expect(runDarvas(scaled, P).events.map((e) => e.idx)).toEqual(runDarvas(b, P).events.map((e) => e.idx));
  });
});

function input(b: Bar[]): StrategyInput {
  return { symbol: 'TEST', asOf: b[b.length - 1]!.date, adj: b, price: priceFeatures(b, b.map((x) => x.close), null), fund: null, annualEps: [], filingDates: [], rsPercentile: 0.9, marketRegime: 'SUPPORTIVE', cfg: cfg.strategies };
}

describe('other modules', () => {
  const rising = bars(Array.from({ length: 400 }, (_, i) => [100 + i * 0.3 + 1, 100 + i * 0.3 - 1, 100 + i * 0.3] as [number, number, number]));
  it('52-week breakout excludes the current bar from the threshold', () => {
    const jump = [...rising.slice(0, -1), { ...rising[rising.length - 1]!, high: 230, close: 229 }];
    const r = evaluate52wHigh(input(jump));
    expect(r.status).toBe('TRIGGERED');
    expect(r.trigger).toBeCloseTo(rising[rising.length - 2]!.high, 4); // prior 252 sessions only (4dp rounding)
    expect(evaluate52wHigh(input(rising)).status).toBe('READY');
    expect(evaluate52wHigh(input(rising.slice(0, 200))).status).toBe('INSUFFICIENT_DATA');
  });
  it('stage analysis labels rising trend as Stage 2 and falling as Stage 4', () => {
    expect(evaluateStage(input(rising)).evidence.stage).toBe('STAGE_2');
    const falling = bars(Array.from({ length: 400 }, (_, i) => [300 - i * 0.5 + 1, 300 - i * 0.5 - 1, 300 - i * 0.5] as [number, number, number]));
    const s = evaluateStage(input(falling));
    expect(s.evidence.stage).toBe('STAGE_4');
    expect(s.status).toBe('INVALID');
  });
  it('swing pivots are only known after N right bars', () => {
    const b = bars([[10, 9, 9.5], [11, 10, 10.5], [12, 11, 11.5], [11, 10, 10.5], [10, 9, 9.5], [9, 8, 8.5], [10, 9, 9.5]]);
    const s = swings(b, 3, 2);
    expect(s.highs).toEqual([{ idx: 2, price: 12, known_idx: 5 }]);
    expect(swings(b.slice(0, 5), 3, 2).highs).toEqual([]);
  });
  it('evaluateAll is deterministic and returns one result per module', () => {
    const a = evaluateAll(input(rising), 0.05);
    const b2 = evaluateAll(input(rising), 0.05);
    expect(a).toEqual(b2);
    expect(new Set(a.map((x) => x.strategy_id)).size).toBe(9);
  });
});
