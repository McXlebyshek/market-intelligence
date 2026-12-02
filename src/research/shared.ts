import { addDays, nextSession } from '../core/calendar.js';
import type { Config } from '../core/config.js';
import { isNum } from '../core/math.js';
import type { Quote } from '../core/types.js';
import { spreadBps } from '../analytics/indicators.js';
import type { Analysis, CompanyRow } from '../screening/pipeline.js';
import { evaluateAll } from '../strategies/index.js';
import type { SetupResult } from '../strategies/types.js';
import type { Db } from '../storage/db.js';
import type { Cell } from '../quality/io.js';
import { rnd } from '../reporting/writer.js';

export function sectorRs126(a: Analysis, row: CompanyRow, cfg: Config): number | null {
  const etf = cfg.benchmarks.sector_etfs[row.sector];
  const e = etf ? a.rows.find((r) => r.symbol === etf) : undefined;
  if (!e?.price || !isNum(e.price.ret_126) || !isNum(row.price?.ret_126)) return null;
  return (1 + row.price!.ret_126!) / (1 + e.price.ret_126) - 1;
}

/** Cross-sectional RS percentile saved by the latest scan:market with the same as_of (or null). */
export async function storedRsPercentile(db: Db, instrumentId: string, asOf: string): Promise<number | null> {
  const r = await db.one(`SELECT json_extract("values", '$.rs_percentile')::DOUBLE AS v FROM features WHERE instrument_id = $1 AND as_of = $2::DATE ORDER BY feature_version DESC LIMIT 1`, [instrumentId, asOf]);
  return r && isNum(r.v) ? (r.v as number) : null;
}

export function setupsFor(row: CompanyRow, a: Analysis, cfg: Config, regime: 'SUPPORTIVE' | 'MIXED' | 'WEAK' | 'UNKNOWN'): SetupResult[] {
  if (!row.series || !row.price) return [];
  return evaluateAll(
    {
      symbol: row.symbol,
      asOf: a.asOf,
      adj: row.series.adj,
      price: row.price,
      fund: row.fund,
      annualEps: row.annual_eps,
      filingDates: row.filing_dates,
      rsPercentile: row.rs_percentile,
      marketRegime: regime,
      cfg: cfg.strategies,
    },
    sectorRs126(a, row, cfg),
  );
}

export function setupCsvRow(s: SetupResult, rawFactor = 1): Record<string, Cell> {
  return {
    symbol: s.symbol,
    strategy_id: s.strategy_id,
    version: s.version,
    status: s.status,
    as_of: s.as_of,
    available_at: s.available_at,
    trigger_adj: s.trigger,
    trigger_raw: s.trigger !== null ? rnd(s.trigger * rawFactor, 4) : null,
    trigger_rule: s.trigger_rule,
    support_adj: s.support,
    resistance_adj: s.resistance,
    stop_candidates: s.initial_stop_candidates.map((c) => `${c.method}=${c.price}`).join(';'),
    invalidation: s.invalidation,
    conditions_met: s.conditions_met,
    conditions_total: s.conditions_total,
    reason_codes: s.reason_codes.join(';'),
    risk_flags: s.risk_flags.join(';'),
    missing: s.missing.join(';'),
    evidence: JSON.stringify(s.evidence),
  };
}

export function quoteRow(q: Quote | undefined, symbol: string, nowIso: string, cfg: Config): Record<string, Cell> {
  if (!q) return { symbol, status: 'NO_QUOTE', feed: null };
  const age = q.quote_at ? Math.round((new Date(nowIso).getTime() - new Date(q.quote_at).getTime()) / 1000) : null;
  const tradeAge = q.last_trade_at ? Math.round((new Date(nowIso).getTime() - new Date(q.last_trade_at).getTime()) / 1000) : null;
  const live = q.session === 'REGULAR' && q.feed !== 'delayed_sip' && age !== null && age <= cfg.freshness.live_quote_max_age_s;
  const status = q.feed === 'fixture' ? 'SYNTHETIC' : q.session === 'CLOSED' ? 'MARKET_CLOSED_NOT_EXECUTION_READY' : live ? 'FRESH' : 'STALE';
  return {
    symbol,
    status,
    feed: q.feed,
    provider: q.provider,
    session: q.session,
    bid: q.bid,
    ask: q.ask,
    bid_size: q.bid_size,
    ask_size: q.ask_size,
    spread_bps: rnd(spreadBps(q.bid, q.ask), 2),
    quote_at: q.quote_at,
    quote_age_seconds: age,
    last_trade_price: q.last_trade_price,
    last_trade_at: q.last_trade_at,
    last_trade_age_seconds: tradeAge,
    day_open: q.day_open,
    day_high: q.day_high,
    day_low: q.day_low,
    day_volume_partial: q.day_volume,
    prev_close: q.prev_close,
    gap_pct: isNum(q.day_open) && isNum(q.prev_close) && q.prev_close > 0 ? rnd(q.day_open / q.prev_close - 1, 5) : null,
    halted: q.halted,
    fetched_at: q.fetched_at,
    note: q.delay_note,
  };
}

/** Event calendar: past filings, corporate actions, and ESTIMATED next filing window (never presented as confirmed). */
export async function eventsFor(db: Db, row: CompanyRow, asOf: string): Promise<Record<string, Cell>[]> {
  const out: Record<string, Cell>[] = [];
  if (row.cik) {
    const f = await db.all(`SELECT form, filed_date::VARCHAR AS d, period_end::VARCHAR AS p, accession, url FROM filings WHERE cik = $1 AND filed_date <= $2::DATE ORDER BY filed_date DESC LIMIT 12`, [row.cik, asOf]);
    for (const x of f) out.push({ symbol: row.symbol, date: x.d as string, type: `FILING_${x.form}`, status: 'REPORTED', detail: `period_end ${x.p ?? '?'}`, source: (x.url as string) ?? `accession ${x.accession}` });
    const lastQ = f.find((x) => ['10-Q', '10-K'].includes(x.form as string));
    if (lastQ) {
      const est = nextSession(addDays(lastQ.d as string, 91));
      out.push({ symbol: row.symbol, date: est, type: 'NEXT_REPORT_WINDOW', status: 'ESTIMATED', detail: 'last 10-Q/10-K filed + ~91 days; verify on investor relations', source: 'heuristic' });
    }
  }
  const ca = await db.all(`SELECT type, effective_date::VARCHAR AS d, factor, cash, details, source FROM corporate_actions WHERE instrument_id = $1 AND effective_date >= $2::DATE - INTERVAL 730 DAY ORDER BY effective_date DESC`, [row.instrument_id, asOf]);
  for (const x of ca) out.push({ symbol: row.symbol, date: x.d as string, type: `CA_${x.type}`, status: (x.d as string) > asOf ? 'ANNOUNCED_FUTURE' : 'EFFECTIVE', detail: `${x.details ?? ''} ${x.factor ?? ''} ${x.cash ?? ''}`.trim(), source: x.source as string });
  return out.sort((a, b) => String(b.date).localeCompare(String(a.date)));
}
