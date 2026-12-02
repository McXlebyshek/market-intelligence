import { describe, expect, it } from 'vitest';
import { easterSunday, isEarlyClose, isTradingDay, latestCompletedSession, nextSession, nyToUtc, previousSession, sessionState, sessionsBetween } from '../../src/core/calendar.js';
import { mad, median, percentileOf, percentileRanks, quantile, stdev } from '../../src/core/math.js';

describe('trading calendar', () => {
  it('knows NYSE holidays incl. Good Friday, Juneteenth, special closures', () => {
    for (const d of ['2025-01-01', '2025-01-09', '2025-01-20', '2025-04-18', '2025-06-19', '2025-07-04', '2025-11-27', '2025-12-25', '2026-04-03', '2026-07-03', '2026-11-26', '2021-12-24', '2022-06-20'])
      expect(isTradingDay(d), d).toBe(false);
    for (const d of ['2025-01-02', '2025-11-28', '2026-11-27', '2026-11-30', '2021-06-18', '2021-12-31']) expect(isTradingDay(d), d).toBe(true);
  });
  it('Easter dates', () => {
    expect(easterSunday(2024)).toBe('2024-03-31');
    expect(easterSunday(2025)).toBe('2025-04-20');
    expect(easterSunday(2026)).toBe('2026-04-05');
  });
  it('early closes', () => {
    expect(isEarlyClose('2026-11-27')).toBe(true);
    expect(isEarlyClose('2025-07-03')).toBe(true);
    expect(isEarlyClose('2025-12-24')).toBe(true);
    expect(isEarlyClose('2026-07-02')).toBe(false); // Jul 4 2026 is Saturday -> Jul 3 holiday, no early close
  });
  it('session navigation does not use UTC midnight', () => {
    expect(nextSession('2026-11-25')).toBe('2026-11-27');
    expect(previousSession('2026-11-30')).toBe('2026-11-27');
    expect(sessionsBetween('2026-11-26', '2026-12-01')).toEqual(['2026-11-27', '2026-11-30', '2026-12-01']);
  });
  it('DST-aware NY -> UTC', () => {
    expect(nyToUtc('2026-07-01', 16, 0)).toBe('2026-07-01T20:00:00.000Z');
    expect(nyToUtc('2026-12-01', 16, 0)).toBe('2026-12-01T21:00:00.000Z');
    expect(nyToUtc('2026-03-09', 9, 30)).toBe('2026-03-09T13:30:00.000Z'); // day after DST start
  });
  it('latest completed session respects close + delay and weekends', () => {
    expect(latestCompletedSession('2026-12-01T20:30:00Z', 30)).toBe('2026-11-30'); // 15:30 ET: not closed yet
    expect(latestCompletedSession('2026-12-01T21:31:00Z', 30)).toBe('2026-12-01');
    expect(latestCompletedSession('2026-11-29T15:00:00Z', 30)).toBe('2026-11-27'); // Sunday
    expect(sessionState('2026-12-01T15:00:00Z')).toBe('REGULAR');
    expect(sessionState('2026-11-26T15:00:00Z')).toBe('CLOSED');
  });
});

describe('math', () => {
  it('percentile ranks use average rank for ties and keep nulls', () => {
    expect(percentileRanks([10, 20, 20, null, 40])).toEqual([0, 0.5, 0.5, null, 1]);
    expect(percentileRanks([1, 2, 3], false)).toEqual([1, 0.5, 0]);
    expect(percentileRanks([5])).toEqual([0.5]);
  });
  it('median/quantile/mad/stdev', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(quantile([1, 2, 3, 4, 5], 0.25)).toBe(2);
    expect(mad([1, 1, 2, 2, 4, 6, 9])).toBe(1);
    expect(stdev([2, 4, 4, 4, 5, 5, 7, 9])).toBeCloseTo(2.13809, 5);
    expect(stdev([1])).toBeNull();
    expect(percentileOf([1, 2, 3, 4], 3)).toBe(0.625);
  });
});
