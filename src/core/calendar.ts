/**
 * NYSE/Nasdaq trading calendar computed from published holiday rules.
 * Session dates are America/New_York calendar dates. Never derive a session from UTC midnight.
 *
 * Rules implemented (regular schedule, 1990+): New Year (Sat not observed, Sun -> Mon), MLK (3rd Mon Jan, from 1998),
 * Presidents Day (3rd Mon Feb), Good Friday, Memorial Day (last Mon May), Juneteenth (from 2022), Independence Day,
 * Labor Day, Thanksgiving, Christmas (Sat -> Fri, Sun -> Mon), plus a list of known special closures.
 * Early closes (13:00 ET): Jul 3 when Jul 4 is a weekday, day after Thanksgiving, Dec 24 when a weekday session.
 * Future exchange announcements may differ: re-verify against the exchange calendar when returning to the project.
 */

const SPECIAL_CLOSURES = new Set([
  '1994-04-27', // Nixon funeral
  '2001-09-11',
  '2001-09-12',
  '2001-09-13',
  '2001-09-14',
  '2004-06-11', // Reagan
  '2007-01-02', // Ford
  '2012-10-29', // Hurricane Sandy
  '2012-10-30',
  '2018-12-05', // G.H.W. Bush
  '2025-01-09', // Carter
]);

export function parseDate(d: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`Invalid date: ${d}`);
  const dt = new Date(`${d}T00:00:00Z`);
  if (Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== d) throw new Error(`Invalid date: ${d}`);
  return dt;
}

export function fmt(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function addDays(d: string, n: number): string {
  const dt = parseDate(d);
  dt.setUTCDate(dt.getUTCDate() + n);
  return fmt(dt);
}

function ymd(y: number, m: number, day: number): string {
  return fmt(new Date(Date.UTC(y, m - 1, day)));
}

function weekday(d: string): number {
  return parseDate(d).getUTCDay();
}

function nthWeekday(y: number, m: number, wd: number, n: number): string {
  const first = new Date(Date.UTC(y, m - 1, 1));
  const offset = (wd - first.getUTCDay() + 7) % 7;
  return ymd(y, m, 1 + offset + (n - 1) * 7);
}

function lastWeekday(y: number, m: number, wd: number): string {
  const last = new Date(Date.UTC(y, m, 0));
  const offset = (last.getUTCDay() - wd + 7) % 7;
  return ymd(y, m, last.getUTCDate() - offset);
}

/** Anonymous Gregorian algorithm. */
export function easterSunday(y: number): string {
  const a = y % 19;
  const b = Math.floor(y / 100);
  const c = y % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return ymd(y, month, day);
}

function observed(d: string): string {
  const wd = weekday(d);
  if (wd === 6) return addDays(d, -1);
  if (wd === 0) return addDays(d, 1);
  return d;
}

const holidayCache = new Map<number, Set<string>>();

export function holidays(y: number): Set<string> {
  const cached = holidayCache.get(y);
  if (cached) return cached;
  const s = new Set<string>();
  const ny = ymd(y, 1, 1);
  if (weekday(ny) === 0) s.add(addDays(ny, 1));
  else if (weekday(ny) !== 6) s.add(ny);
  if (y >= 1998) s.add(nthWeekday(y, 1, 1, 3));
  s.add(nthWeekday(y, 2, 1, 3));
  s.add(addDays(easterSunday(y), -2));
  s.add(lastWeekday(y, 5, 1));
  if (y >= 2022) s.add(observed(ymd(y, 6, 19)));
  s.add(observed(ymd(y, 7, 4)));
  s.add(nthWeekday(y, 9, 1, 1));
  s.add(nthWeekday(y, 11, 4, 4));
  s.add(observed(ymd(y, 12, 25)));
  holidayCache.set(y, s);
  return s;
}

export function isTradingDay(d: string): boolean {
  const wd = weekday(d);
  if (wd === 0 || wd === 6) return false;
  if (SPECIAL_CLOSURES.has(d)) return false;
  return !holidays(Number(d.slice(0, 4))).has(d);
}

export function isEarlyClose(d: string): boolean {
  if (!isTradingDay(d)) return false;
  const y = Number(d.slice(0, 4));
  const jul3 = ymd(y, 7, 3);
  const jul4wd = weekday(ymd(y, 7, 4));
  if (d === jul3 && jul4wd >= 1 && jul4wd <= 5) return true;
  if (d === addDays(nthWeekday(y, 11, 4, 4), 1)) return true;
  if (d === ymd(y, 12, 24)) return true;
  return false;
}

export function nextSession(d: string): string {
  let x = addDays(d, 1);
  while (!isTradingDay(x)) x = addDays(x, 1);
  return x;
}

export function previousSession(d: string): string {
  let x = addDays(d, -1);
  while (!isTradingDay(x)) x = addDays(x, -1);
  return x;
}

/** Latest session date <= d. */
export function sessionOnOrBefore(d: string): string {
  return isTradingDay(d) ? d : previousSession(d);
}

export function sessionsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  let x = isTradingDay(from) ? from : nextSession(from);
  while (x <= to) {
    out.push(x);
    x = nextSession(x);
  }
  return out;
}

/** UTC offset in minutes for America/New_York at a given UTC instant (handles DST). */
export function nyOffsetMinutes(utc: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(utc);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  return Math.round((asUtc - Math.floor(utc.getTime() / 60000) * 60000) / 60000);
}

/** Convert a New York wall-clock time on a date to a UTC ISO string. */
export function nyToUtc(date: string, hh: number, mm: number): string {
  parseDate(date);
  const base = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), hh, mm);
  let off = nyOffsetMinutes(new Date(base));
  let utc = base - off * 60000;
  off = nyOffsetMinutes(new Date(utc));
  utc = base - off * 60000;
  return new Date(utc).toISOString();
}

export function sessionCloseUtc(d: string): string {
  return isEarlyClose(d) ? nyToUtc(d, 13, 0) : nyToUtc(d, 16, 0);
}

export function sessionOpenUtc(d: string): string {
  return nyToUtc(d, 9, 30);
}

/** New York calendar date of a UTC instant. */
export function nyDate(utcIso: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(utcIso));
}

/** Market session state at a UTC instant. */
export function sessionState(utcIso: string): 'PRE' | 'REGULAR' | 'POST' | 'CLOSED' {
  const d = nyDate(utcIso);
  if (!isTradingDay(d)) return 'CLOSED';
  const t = new Date(utcIso).getTime();
  const pre = new Date(nyToUtc(d, 4, 0)).getTime();
  const open = new Date(sessionOpenUtc(d)).getTime();
  const close = new Date(sessionCloseUtc(d)).getTime();
  const post = new Date(nyToUtc(d, 20, 0)).getTime();
  if (t >= open && t < close) return 'REGULAR';
  if (t >= pre && t < open) return 'PRE';
  if (t >= close && t < post) return 'POST';
  return 'CLOSED';
}

/** Latest fully completed session at a UTC instant, given an availability delay after close. */
export function latestCompletedSession(nowIso: string, delayMinutes = 15): string {
  let d = sessionOnOrBefore(nyDate(nowIso));
  const ready = new Date(sessionCloseUtc(d)).getTime() + delayMinutes * 60000;
  if (new Date(nowIso).getTime() < ready) d = previousSession(d);
  return d;
}

/** ISO week key (YYYY-Www) used for weekly aggregation. */
export function isoWeekKey(d: string): string {
  const dt = parseDate(d);
  const day = (dt.getUTCDay() + 6) % 7;
  dt.setUTCDate(dt.getUTCDate() - day + 3);
  const firstThursday = new Date(Date.UTC(dt.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((dt.getTime() - firstThursday.getTime()) / 86400000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
  return `${dt.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}
