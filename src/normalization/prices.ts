import { isoWeekKey } from '../core/calendar.js';
import type { Bar, CorporateAction } from '../core/types.js';

export interface AdjustedSeries {
  dates: string[];
  raw: Bar[]; // raw prices: use for orders, stops, ledger
  adj: Bar[]; // split-adjusted OHLC and split-adjusted volume: use for technical features
  /** Total-return index (split+dividend adjusted), starting at adj close of first bar; null when dividends unknown. */
  tr: number[] | null;
  returnBasis: 'TOTAL_RETURN' | 'PRICE_RETURN';
  splitsApplied: { date: string; factor: number }[];
  /** Factor to convert a raw price on a date to the adjusted (as-of) scale: adj = raw / factor. */
  factorAt: (date: string) => number;
}

/**
 * Apply only corporate actions effective on/before `asOf` and available by `asOfCutoffUtc` (no look-ahead).
 * Split factor f = new shares per old share. Adjusted price = raw / cumulative factor of splits after the bar date.
 */
export function adjustSeries(
  raw: Bar[],
  actions: CorporateAction[],
  asOf: string,
  asOfCutoffUtc: string,
  dividendsKnown: boolean,
): AdjustedSeries {
  const bars = raw.filter((b) => b.date <= asOf);
  const known = actions.filter((a) => a.effective_date <= asOf && a.available_at <= asOfCutoffUtc);
  const splits = known
    .filter((a) => a.type === 'SPLIT' && a.factor && a.factor > 0 && Number.isFinite(a.factor))
    .map((a) => ({ date: a.effective_date, factor: a.factor! }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const factorAt = (date: string): number => {
    let f = 1;
    for (const s of splits) if (s.date > date) f *= s.factor;
    return f;
  };
  const adj = bars.map((b) => {
    const f = factorAt(b.date);
    return { date: b.date, open: b.open / f, high: b.high / f, low: b.low / f, close: b.close / f, volume: b.volume * f };
  });
  let tr: number[] | null = null;
  if (dividendsKnown) {
    const divs = new Map<string, number>();
    for (const a of known) if (a.type === 'CASH_DIVIDEND' && a.cash && a.cash > 0) divs.set(a.effective_date, (divs.get(a.effective_date) ?? 0) + a.cash / factorAt(a.effective_date));
    tr = [];
    for (let i = 0; i < adj.length; i++) {
      if (i === 0) tr.push(adj[0]!.close);
      else {
        const d = divs.get(adj[i]!.date) ?? 0;
        tr.push(tr[i - 1]! * ((adj[i]!.close + d) / adj[i - 1]!.close));
      }
    }
  }
  return {
    dates: adj.map((b) => b.date),
    raw: bars,
    adj,
    tr,
    returnBasis: tr ? 'TOTAL_RETURN' : 'PRICE_RETURN',
    splitsApplied: splits,
    factorAt,
  };
}

export function aggregate(bars: Bar[], period: 'W' | 'M'): (Bar & { period: string; sessions: number })[] {
  const out: (Bar & { period: string; sessions: number })[] = [];
  for (const b of bars) {
    const key = period === 'W' ? isoWeekKey(b.date) : b.date.slice(0, 7);
    const last = out[out.length - 1];
    if (last && last.period === key) {
      last.high = Math.max(last.high, b.high);
      last.low = Math.min(last.low, b.low);
      last.close = b.close;
      last.volume += b.volume;
      last.date = b.date;
      last.sessions++;
    } else out.push({ ...b, period: key, sessions: 1 });
  }
  return out;
}

/** Basic bar sanity checks; returns reasons for rejected bars. */
export function validateBars(bars: Bar[]): { valid: Bar[]; rejected: { date: string; reason: string }[] } {
  const valid: Bar[] = [];
  const rejected: { date: string; reason: string }[] = [];
  let prevDate = '';
  for (const b of bars) {
    const vals = [b.open, b.high, b.low, b.close, b.volume];
    if (!vals.every((v) => typeof v === 'number' && Number.isFinite(v))) rejected.push({ date: b.date, reason: 'NON_FINITE' });
    else if (b.open <= 0 || b.close <= 0 || b.low <= 0) rejected.push({ date: b.date, reason: 'NON_POSITIVE_PRICE' });
    else if (b.high < Math.max(b.open, b.close, b.low) - 1e-9 || b.low > Math.min(b.open, b.close) + 1e-9) rejected.push({ date: b.date, reason: 'OHLC_INCONSISTENT' });
    else if (b.volume < 0) rejected.push({ date: b.date, reason: 'NEGATIVE_VOLUME' });
    else if (b.date <= prevDate) rejected.push({ date: b.date, reason: 'DUPLICATE_OR_UNORDERED' });
    else {
      valid.push(b);
      prevDate = b.date;
    }
  }
  return { valid, rejected };
}
