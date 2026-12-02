/** Typed read/write helpers over DuckDB. All historical reads take an as-of and enforce availability. */
import { nextSession, sessionCloseUtc } from '../core/calendar.js';
import type { Bar, CorporateAction, Fact, Filing, FinancialPeriod, Instrument, Issuer, MacroObservation, Quote } from '../core/types.js';
import { normalizeFacts } from '../normalization/financials.js';
import type { UniverseRecord } from '../providers/types.js';
import type { Db } from './db.js';

export function cutoffUtc(asOf: string, delayMinutes: number): string {
  return new Date(new Date(sessionCloseUtc(asOf)).getTime() + delayMinutes * 60000).toISOString();
}

export async function upsertUniverse(db: Db, records: UniverseRecord[]): Promise<{ instruments: number; issuers: number }> {
  const issuers = new Map<string, Issuer>();
  for (const r of records) if (r.issuer) issuers.set(r.issuer.issuer_id, r.issuer);
  await db.insert(
    'issuers',
    { issuer_id: 'VARCHAR', cik: 'VARCHAR', legal_name: 'VARCHAR', sic: 'VARCHAR', fiscal_year_end: 'VARCHAR', country: 'VARCHAR', is_foreign_filer: 'BOOLEAN' },
    [...issuers.values()] as unknown as Record<string, unknown>[],
    'replace',
  );
  await db.insert(
    'instruments',
    { instrument_id: 'VARCHAR', issuer_id: 'VARCHAR', symbol: 'VARCHAR', share_class: 'VARCHAR', currency: 'VARCHAR', exchange: 'VARCHAR', type: 'VARCHAR', inception: 'DATE', inactive_date: 'DATE', name: 'VARCHAR' },
    records.map((r) => r.instrument) as unknown as Record<string, unknown>[],
    'replace',
  );
  // Only add (instrument, symbol) pairs not yet known: a daily listing snapshot must not create a new history row each day.
  const known = new Set((await db.all(`SELECT instrument_id || '|' || symbol AS k FROM symbol_history`)).map((r) => r.k as string));
  await db.insert(
    'symbol_history',
    { instrument_id: 'VARCHAR', symbol: 'VARCHAR', valid_from: 'DATE', valid_to: 'DATE', known_at: 'TIMESTAMP' },
    records.flatMap((r) => r.symbolHistory).filter((h) => !known.has(`${h.instrument_id}|${h.symbol}`)) as unknown as Record<string, unknown>[],
    'replace',
  );
  const cls = records
    .filter((r) => r.issuer && r.sector)
    .map((r) => ({ issuer_id: r.issuer!.issuer_id, group_id: `sector:${r.sector}`, weight: 1, valid_from: '1900-01-01', valid_to: null, known_at: new Date().toISOString(), source: r.sectorSource, confidence: r.sectorSource === 'fixture' ? 'HIGH' : 'MEDIUM' }));
  const uniq = new Map(cls.map((c) => [`${c.issuer_id}|${c.group_id}`, c]));
  await db.insert(
    'classifications',
    { issuer_id: 'VARCHAR', group_id: 'VARCHAR', weight: 'DOUBLE', valid_from: 'DATE', valid_to: 'DATE', known_at: 'TIMESTAMP', source: 'VARCHAR', confidence: 'VARCHAR' },
    [...uniq.values()],
    'replace',
  );
  return { instruments: records.length, issuers: issuers.size };
}

const BAR_COLS = {
  instrument_id: 'VARCHAR',
  interval: 'VARCHAR',
  session_date: 'DATE',
  timestamp_utc: 'TIMESTAMP',
  open: 'DOUBLE',
  high: 'DOUBLE',
  low: 'DOUBLE',
  close: 'DOUBLE',
  volume: 'DOUBLE',
  adjustment: 'VARCHAR',
  feed: 'VARCHAR',
  provider: 'VARCHAR',
  available_at: 'TIMESTAMP',
  revision: 'INTEGER',
};

/**
 * Idempotent bar ingest. Unchanged bars are skipped. A changed bar becomes a new revision whose availability
 * is the fetch time (a late correction is not known retroactively). First-seen historical bars are assumed
 * available at session close + delay (provider history reflects final values: documented limitation).
 */
export async function ingestBars(
  db: Db,
  instrumentId: string,
  bars: Bar[],
  meta: { provider: string; feed: string; fetchedAt: string; delayMinutes: number },
): Promise<{ inserted: number; revised: number; unchanged: number }> {
  if (!bars.length) return { inserted: 0, revised: 0, unchanged: 0 };
  const minDate = bars[0]!.date;
  const existing = await db.all(
    `SELECT session_date::VARCHAR AS d, open, high, low, close, volume, revision FROM bars
     WHERE instrument_id = $1 AND interval = '1d' AND feed = $2 AND session_date >= $3::DATE
     QUALIFY row_number() OVER (PARTITION BY session_date ORDER BY revision DESC) = 1`,
    [instrumentId, meta.feed, minDate],
  );
  const ex = new Map(existing.map((r) => [r.d as string, r]));
  const rows: Record<string, unknown>[] = [];
  let revised = 0;
  let unchanged = 0;
  for (const b of bars) {
    const e = ex.get(b.date);
    const close = sessionCloseUtc(b.date);
    const base = { instrument_id: instrumentId, interval: '1d', session_date: b.date, timestamp_utc: close, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, adjustment: 'raw', feed: meta.feed, provider: meta.provider };
    if (!e) {
      const avail = new Date(new Date(close).getTime() + meta.delayMinutes * 60000).toISOString();
      rows.push({ ...base, available_at: avail < meta.fetchedAt ? avail : meta.fetchedAt, revision: 0 });
    } else if ([e.open, e.high, e.low, e.close, e.volume].some((v, k) => Math.abs(Number(v) - [b.open, b.high, b.low, b.close, b.volume][k]!) > 1e-9)) {
      rows.push({ ...base, available_at: meta.fetchedAt, revision: Number(e.revision) + 1 });
      revised++;
    } else unchanged++;
  }
  await db.insert('bars', BAR_COLS, rows, 'ignore');
  return { inserted: rows.length - revised, revised, unchanged };
}

/** Latest known revision per session with available_at <= cutoff. Raw (unadjusted) values. */
export async function loadBars(db: Db, instrumentId: string, asOf: string, cutoff: string, feed?: string): Promise<Bar[]> {
  const rows = await db.all(
    `SELECT session_date::VARCHAR AS date, open, high, low, close, volume FROM bars
     WHERE instrument_id = $1 AND interval = '1d' AND session_date <= $2::DATE AND available_at <= $3::TIMESTAMP ${feed ? 'AND feed = $4' : ''}
     QUALIFY row_number() OVER (PARTITION BY session_date ORDER BY revision DESC) = 1
     ORDER BY session_date`,
    feed ? [instrumentId, asOf, cutoff, feed] : [instrumentId, asOf, cutoff],
  );
  return rows.map((r) => ({ date: r.date as string, open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: Number(r.volume) }));
}

/** Bulk load of all bars for many instruments (single scan). */
export async function loadAllBars(db: Db, asOf: string, cutoff: string, fromDate: string): Promise<Map<string, Bar[]>> {
  const rows = await db.all(
    `SELECT instrument_id, session_date::VARCHAR AS date, open, high, low, close, volume FROM bars
     WHERE interval = '1d' AND session_date <= $1::DATE AND session_date >= $2::DATE AND available_at <= $3::TIMESTAMP
     QUALIFY row_number() OVER (PARTITION BY instrument_id, session_date ORDER BY revision DESC) = 1
     ORDER BY instrument_id, session_date`,
    [asOf, fromDate, cutoff],
  );
  const out = new Map<string, Bar[]>();
  for (const r of rows) {
    const id = r.instrument_id as string;
    let list = out.get(id);
    if (!list) out.set(id, (list = []));
    list.push({ date: r.date as string, open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: Number(r.volume) });
  }
  return out;
}

export async function feedsInUse(db: Db): Promise<string[]> {
  return (await db.all('SELECT DISTINCT feed FROM bars ORDER BY feed')).map((r) => r.feed as string);
}

export async function ingestActions(db: Db, actions: CorporateAction[]): Promise<number> {
  return db.insert(
    'corporate_actions',
    { instrument_id: 'VARCHAR', type: 'VARCHAR', effective_date: 'DATE', announced_at: 'TIMESTAMP', factor: 'DOUBLE', cash: 'DOUBLE', source: 'VARCHAR', available_at: 'TIMESTAMP', details: 'VARCHAR' },
    actions as unknown as Record<string, unknown>[],
    'ignore',
  );
}

export async function loadActions(db: Db, cutoff: string): Promise<Map<string, CorporateAction[]>> {
  const rows = await db.all(
    `SELECT instrument_id, type, effective_date::VARCHAR AS effective_date, announced_at::VARCHAR AS announced_at, factor, cash, source,
            strftime(available_at, '%Y-%m-%dT%H:%M:%S.000Z') AS available_at, details
     FROM corporate_actions WHERE available_at <= $1::TIMESTAMP ORDER BY effective_date`,
    [cutoff],
  );
  const out = new Map<string, CorporateAction[]>();
  for (const r of rows) {
    const a = { ...r, factor: r.factor === null ? null : Number(r.factor), cash: r.cash === null ? null : Number(r.cash) } as unknown as CorporateAction;
    const list = out.get(a.instrument_id) ?? [];
    list.push(a);
    out.set(a.instrument_id, list);
  }
  return out;
}

export async function ingestFundamentals(db: Db, issuer: Issuer, facts: Fact[], filings: Filing[]): Promise<{ facts: number; periods: number; skippedUnits: number }> {
  if (!issuer.cik) return { facts: 0, periods: 0, skippedUnits: 0 };
  // facts: append-only, dedupe on natural key
  const existing = new Set(
    (await db.all(`SELECT taxonomy||'|'||tag||'|'||unit||'|'||coalesce(start::VARCHAR,'')||'|'||"end"::VARCHAR||'|'||accession||'|'||value AS k FROM facts WHERE cik = $1`, [issuer.cik])).map((r) => r.k as string),
  );
  const fresh = facts.filter((f) => !existing.has(`${f.taxonomy}|${f.tag}|${f.unit}|${f.start ?? ''}|${f.end}|${f.accession}|${f.value}`));
  await db.insert(
    'facts',
    { cik: 'VARCHAR', taxonomy: 'VARCHAR', tag: 'VARCHAR', unit: 'VARCHAR', start: 'DATE', end: 'DATE', value: 'DOUBLE', accession: 'VARCHAR', fy: 'INTEGER', fp: 'VARCHAR', form: 'VARCHAR', filed: 'DATE', frame: 'VARCHAR' },
    fresh as unknown as Record<string, unknown>[],
  );
  await db.insert(
    'filings',
    { cik: 'VARCHAR', accession: 'VARCHAR', form: 'VARCHAR', period_end: 'DATE', accepted_at: 'TIMESTAMP', filed_date: 'DATE', url: 'VARCHAR', is_amendment: 'BOOLEAN' },
    filings.map((f) => ({ ...f, accepted_at: f.accepted_at ? f.accepted_at.replace(/Z?$/, '') : null })) as unknown as Record<string, unknown>[],
    'ignore',
  );
  const allFacts = await loadFacts(db, issuer.cik);
  const norm = normalizeFacts(issuer.issuer_id, allFacts, issuer.fiscal_year_end);
  await db.insert(
    'financial_periods',
    { issuer_id: 'VARCHAR', fiscal_year: 'INTEGER', fiscal_period: 'VARCHAR', period_start: 'DATE', period_end: 'DATE', metric: 'VARCHAR', value: 'DOUBLE', unit: 'VARCHAR', lineage: 'VARCHAR', accession: 'VARCHAR', filed: 'DATE', available_at: 'DATE', quality: 'VARCHAR' },
    norm.periods as unknown as Record<string, unknown>[],
    'ignore',
  );
  return { facts: fresh.length, periods: norm.periods.length, skippedUnits: norm.skippedUnits };
}

export async function loadFacts(db: Db, cik: string): Promise<Fact[]> {
  const rows = await db.all(`SELECT cik, taxonomy, tag, unit, start::VARCHAR AS start, "end"::VARCHAR AS "end", value, accession, fy, fp, form, filed::VARCHAR AS filed, frame FROM facts WHERE cik = $1`, [cik]);
  return rows.map((r) => ({ ...r, value: Number(r.value), fy: r.fy === null ? null : Number(r.fy) }) as unknown as Fact);
}

export async function loadPeriods(db: Db, asOf: string): Promise<Map<string, FinancialPeriod[]>> {
  const rows = await db.all(
    `SELECT issuer_id, fiscal_year, fiscal_period, period_start::VARCHAR AS period_start, period_end::VARCHAR AS period_end, metric, value, unit, lineage,
            accession, filed::VARCHAR AS filed, available_at::VARCHAR AS available_at, quality
     FROM financial_periods WHERE available_at <= $1::DATE`,
    [asOf],
  );
  const out = new Map<string, FinancialPeriod[]>();
  for (const r of rows) {
    const p = { ...r, value: Number(r.value), fiscal_year: Number(r.fiscal_year) } as unknown as FinancialPeriod;
    const list = out.get(p.issuer_id) ?? [];
    list.push(p);
    out.set(p.issuer_id, list);
  }
  return out;
}

export async function loadFilingDates(db: Db, asOf: string): Promise<Map<string, string[]>> {
  const rows = await db.all(`SELECT cik, filed_date::VARCHAR AS d FROM filings WHERE form IN ('10-Q','10-K','20-F','40-F','6-K') AND filed_date <= $1::DATE ORDER BY filed_date`, [asOf]);
  const out = new Map<string, string[]>();
  for (const r of rows) out.set(r.cik as string, [...(out.get(r.cik as string) ?? []), r.d as string]);
  return out;
}

export async function ingestMacro(db: Db, obs: MacroObservation[]): Promise<number> {
  return db.insert(
    'macro_observations',
    { series_id: 'VARCHAR', observation_date: 'DATE', realtime_start: 'DATE', value: 'DOUBLE', source: 'VARCHAR' },
    obs as unknown as Record<string, unknown>[],
    'ignore',
  );
}

/** For each observation date, the latest vintage with realtime_start <= asOf (ALFRED-style PIT). */
export async function loadMacro(db: Db, seriesId: string, asOf: string): Promise<{ date: string; value: number | null; vintage: string }[]> {
  const rows = await db.all(
    `SELECT observation_date::VARCHAR AS date, value, realtime_start::VARCHAR AS vintage FROM macro_observations
     WHERE series_id = $1 AND realtime_start <= $2::DATE
     QUALIFY row_number() OVER (PARTITION BY observation_date ORDER BY realtime_start DESC) = 1
     ORDER BY observation_date`,
    [seriesId, asOf],
  );
  return rows.map((r) => ({ date: r.date as string, value: r.value === null ? null : Number(r.value), vintage: r.vintage as string }));
}

export interface InstrumentRow extends Instrument {
  cik: string | null;
  legal_name: string | null;
  sic: string | null;
  sector: string | null;
  sector_source: string | null;
  is_foreign_filer: boolean | null;
  fiscal_year_end: string | null;
}

export async function loadInstruments(db: Db): Promise<InstrumentRow[]> {
  const rows = await db.all(`
    SELECT i.instrument_id, i.issuer_id, i.symbol, i.share_class, i.currency, i.exchange, i.type, i.inception::VARCHAR AS inception,
           i.inactive_date::VARCHAR AS inactive_date, i.name, s.cik, s.legal_name, s.sic, s.is_foreign_filer, s.fiscal_year_end,
           replace(c.group_id, 'sector:', '') AS sector, c.source AS sector_source
    FROM instruments i LEFT JOIN issuers s USING (issuer_id)
    LEFT JOIN classifications c ON c.issuer_id = i.issuer_id AND c.group_id LIKE 'sector:%'
    ORDER BY i.symbol`);
  return rows as unknown as InstrumentRow[];
}

/** Resolve a ticker as of a date via symbol_history (handles ticker changes), else current symbol. */
export async function resolveSymbol(db: Db, symbol: string, asOf?: string): Promise<string | null> {
  const s = symbol.trim().toUpperCase();
  if (!/^[A-Z0-9.-]{1,12}$/.test(s)) return null;
  const r = asOf
    ? await db.one(`SELECT instrument_id FROM symbol_history WHERE symbol = $1 AND valid_from <= $2::DATE AND (valid_to IS NULL OR valid_to >= $2::DATE) ORDER BY valid_from DESC LIMIT 1`, [s, asOf])
    : undefined;
  if (r) return r.instrument_id as string;
  const c = await db.one('SELECT instrument_id FROM instruments WHERE symbol = $1', [s]);
  if (c) return c.instrument_id as string;
  const h = await db.one('SELECT instrument_id FROM symbol_history WHERE symbol = $1 ORDER BY valid_from DESC LIMIT 1', [s]);
  return (h?.instrument_id as string | undefined) ?? null;
}

export async function saveQuotes(db: Db, quotes: Quote[], runId: string): Promise<void> {
  await db.insert(
    'quotes',
    {
      instrument_id: 'VARCHAR', symbol: 'VARCHAR', bid: 'DOUBLE', ask: 'DOUBLE', bid_size: 'DOUBLE', ask_size: 'DOUBLE', last_trade_price: 'DOUBLE', last_trade_size: 'DOUBLE',
      last_trade_at: 'TIMESTAMP', quote_at: 'TIMESTAMP', fetched_at: 'TIMESTAMP', day_open: 'DOUBLE', day_high: 'DOUBLE', day_low: 'DOUBLE', day_volume: 'DOUBLE',
      prev_close: 'DOUBLE', session: 'VARCHAR', feed: 'VARCHAR', provider: 'VARCHAR', delay_note: 'VARCHAR', halted: 'BOOLEAN', run_id: 'VARCHAR',
    },
    quotes.map((q) => ({ ...q, run_id: runId })) as unknown as Record<string, unknown>[],
  );
}

export { nextSession };
