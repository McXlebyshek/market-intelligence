import type { Config } from '../core/config.js';
import { isNum } from '../core/math.js';
import type { Quote } from '../core/types.js';
import { sma } from '../analytics/indicators.js';
import { sizePosition } from '../portfolio/risk.js';
import type { Cell } from '../quality/io.js';
import { renderPng, svgChart } from '../reporting/charts.js';
import { DISCLAIMER, syntheticBanner, writeCommon, writePrompts } from '../reporting/common.js';
import { mdTable, rnd, type ReportWriter } from '../reporting/writer.js';
import type { Analysis, CompanyRow } from '../screening/pipeline.js';
import { summarizeSetups } from '../strategies/index.js';
import type { Db } from '../storage/db.js';
import { eventsFor, quoteRow, setupCsvRow, setupsFor } from './shared.js';

export interface EntriesInput {
  rows: CompanyRow[];
  unknown: string[];
  quotes: Map<string, Quote>;
  streamNote: string | null;
  openRiskUsd: number;
  sectorExposure: Map<string, number>;
  regime: 'SUPPORTIVE' | 'MIXED' | 'WEAK' | 'UNKNOWN';
  nowIso: string;
  profile: string;
}

export async function writeEntriesReport(w: ReportWriter, db: Db, cfg: Config, a: Analysis, x: EntriesInput): Promise<string> {
  const setupRows: Record<string, Cell>[] = [];
  const summaryRows: Record<string, Cell>[] = [];
  const quoteRows: Record<string, Cell>[] = [];
  const riskRows: Record<string, Cell>[] = [];
  const eventRows: Record<string, Cell>[] = [];
  const equitySet = cfg.risk.account_equity !== null && cfg.risk.available_cash !== null;
  for (const r of x.rows) {
    const setups = setupsFor(r, a, cfg, x.regime);
    const sum = summarizeSetups(setups);
    for (const s of setups) setupRows.push(setupCsvRow(s));
    const q = quoteRow(x.quotes.get(r.symbol), r.symbol, x.nowIso, cfg);
    quoteRows.push(q);
    const lastClose = r.last_close_raw;
    const nextEvent = (await eventsFor(db, r, a.asOf)).filter((e) => e.status === 'ESTIMATED' || e.status === 'ANNOUNCED_FUTURE');
    eventRows.push(...(await eventsFor(db, r, a.asOf)));
    const noEntry: string[] = [];
    if (!sum.best) noEntry.push('NO_READY_OR_TRIGGERED_PRICE_SETUP');
    if (q.status !== 'FRESH') noEntry.push(`QUOTE_${q.status}`);
    if (x.regime === 'WEAK') noEntry.push('WEAK_MARKET_REGIME');
    if (isNum(q.spread_bps) && (q.spread_bps as number) > cfg.risk.max_spread_bps) noEntry.push('SPREAD_TOO_WIDE');
    if (nextEvent.length) noEntry.push(`UPCOMING_EVENT_${nextEvent[0]!.date}`);
    summaryRows.push({
      symbol: r.symbol,
      summary: sum.summary,
      best_strategy: sum.best?.strategy_id ?? null,
      best_status: sum.best?.status ?? null,
      trigger_raw: sum.best?.trigger ?? null,
      last_close_raw: lastClose,
      distance_to_trigger: sum.best?.trigger && lastClose ? rnd(lastClose / sum.best.trigger - 1, 5) : null,
      conflicts: sum.conflicts.join('; '),
      quote_status: q.status as string,
      no_entry_reasons: noEntry.join(';'),
      action_hint: sum.best && noEntry.length === 0 ? 'CONDITIONAL_ENTRY_REVIEW' : sum.best ? 'WAIT (check reasons)' : 'WAIT/NO_TRADE',
    });
    // Risk scenarios for each candidate (entry trigger x each stop candidate, separately, never averaged)
    for (const s of setups.filter((z) => ['TRIGGERED', 'READY'].includes(z.status) && z.trigger !== null)) {
      for (const stop of s.initial_stop_candidates) {
        const res = sizePosition({ entry: s.trigger!, stop: stop.price, equity: cfg.risk.account_equity, cash: cfg.risk.available_cash, openRiskUsd: x.openRiskUsd, sectorExposureUsd: x.sectorExposure.get(r.sector) ?? 0, risk: cfg.risk });
        riskRows.push({ symbol: r.symbol, strategy_id: s.strategy_id, setup_status: s.status, entry_raw: s.trigger, stop_method: stop.method, stop_raw: stop.price, risk_pct_of_entry: rnd((s.trigger! - stop.price) / s.trigger!, 5), sizing_status: res.status, quantity: equitySet ? res.quantity : null, risk_per_share: res.risk_per_share, risk_budget: res.risk_budget, total_risk_with_fees: res.total_risk, notional: res.notional, entry_fee: res.entry_fee, exit_fee_est: res.exit_fee_est, gap_stress_loss: res.gap_stress_loss, binding_constraint: res.binding_constraint, reasons: res.reasons.join(';') });
      }
    }
    // chart
    const s = r.series;
    if (s && s.adj.length > 60) {
      const tail = Math.max(0, s.adj.length - 126);
      const c = s.adj.map((b) => b.close);
      const d = setups.find((z) => z.strategy_id === 'darvas');
      const hl = [d?.resistance ? { y: d.resistance, label: `box top ${d.resistance}` } : null, d?.support ? { y: d.support, label: `box bottom ${d.support}`, color: '#2e8b57' } : null, d?.trigger ? { y: d.trigger, label: `trigger ${d.trigger}`, color: '#d9822b' } : null].filter(Boolean) as { y: number; label: string; color?: string }[];
      w.binary(`charts/${r.symbol}.png`, renderPng(svgChart({ title: `${r.symbol}: last 126 sessions with computed levels`, subtitle: `as_of ${a.asOf} · adj scale = current raw scale · setups in entry_setups.csv`, dates: s.dates.slice(tail), lines: [{ name: 'close adj', values: c.slice(tail) }, { name: 'SMA20', values: sma(c, 20).slice(tail) }, { name: 'SMA50', values: sma(c, 50).slice(tail) }], hlines: hl, yLabel: 'USD', bars: { values: s.adj.slice(tail).map((b) => b.volume), label: 'volume' } })), 'png', `${r.symbol} entry chart`);
    }
  }
  for (const u of x.unknown) summaryRows.push({ symbol: u, summary: 'INSUFFICIENT_DATA: unknown ticker', action_hint: 'RESEARCH_FIRST' });
  w.csv('watchlist.csv', (await db.all(`SELECT symbol, status, reason, created_at::VARCHAR AS created_at, review_due::VARCHAR AS review_due FROM watchlist ORDER BY symbol`)) as Record<string, Cell>[], 'Owner-approved watchlist');
  w.csv('entry_summary.csv', summaryRows, 'One row per ticker: best setup, no-entry reasons');
  w.csv('entry_setups.csv', setupRows, 'One row per ticker per strategy (levels on as_of scale = raw)');
  w.csv('quotes.csv', quoteRows, `Snapshot quotes${x.streamNote ? ` (${x.streamNote})` : ''}`);
  if (equitySet) w.csv('risk_scenarios.csv', riskRows, 'Position sizing per entry/stop candidate with exact fees (no leverage)');
  else w.csv('risk_scenarios.csv', riskRows.map((r) => ({ ...r, quantity: null, note: 'account_equity/available_cash not set in user/config.json: analytic levels only' })), 'Risk per share only (equity not configured)');
  w.csv('events.csv', eventRows, 'Filings, corporate actions, ESTIMATED next report windows');
  const files = ['manifest.json', 'sources.csv', 'data_quality.md', 'watchlist.csv', 'entry_summary.csv', 'entry_setups.csv', 'quotes.csv', 'risk_scenarios.csv', 'events.csv', 'charts/'];
  writePrompts(w, [{ id: '07_entry', file: '07_entry.md', files: [...files, '(досье research и тезисы)'], tickers: x.rows.map((r) => r.symbol) }], { runId: w.runId, asOf: a.asOf });
  const stale = quoteRows.filter((q) => q.status !== 'FRESH').length;
  const status = x.unknown.length || stale ? 'PARTIAL' : 'COMPLETE';
  await writeCommon(
    w,
    {
      cfg,
      db,
      runId: w.runId,
      asOf: a.asOf,
      reportType: 'entries',
      feeds: [...new Set([...a.feeds, ...[...x.quotes.values()].map((q) => q.feed)])],
      priceAdjustment: 'levels on as_of split-adjusted scale (= current raw scale)',
      coverage: { tickers: x.rows.length, unknown: x.unknown, quotes_not_fresh: stale },
      status,
      qualityLines: [
        `- Котировки не FRESH: ${stale} из ${quoteRows.length}. Вне регулярной сессии статус execution-ready не выдается.`,
        x.streamNote ? `- Stream: ${x.streamNote}` : '- Stream не использовался (REST snapshot).',
        '- IEX = одна площадка; не сравнивать объем IEX с полным SIP-объемом. Частичный дневной объем не сравнивается со средним полным днем.',
        equitySet ? `- Equity задан: размер позиции рассчитан (risk/trade ${cfg.risk.risk_per_trade_pct}, cap open risk ${cfg.risk.portfolio_open_risk_cap_pct}).` : '- account_equity не задан: только аналитические уровни, без количества.',
        '- Скрипт не следит за рынком после завершения и не выставляет ордера. Стоп — на стороне брокера.',
      ],
      readmeLines: [DISCLAIMER, '', mdTable(['ticker', 'сводка', 'причины не входить'], summaryRows.map((s) => [s.symbol as string, s.summary as string, (s.no_entry_reasons as string) ?? ''])), '', 'Перед сделкой: проверить исполнимый bid/ask у брокера, тип ордера, дату отчета; WAIT и NO_TRADE — нормальные результаты.', syntheticBanner(cfg)],
    },
    [{ title: 'Пакет для 07_entry', files: files.filter((f) => !f.endsWith('/')).concat(['prompts/07_entry.md']) }],
  );
  return w.finalize({ created_at: new Date().toISOString(), as_of: a.asOf, profile: x.profile, mode: cfg.mode, tickers: x.rows.map((r) => r.symbol), unknown: x.unknown, stream: x.streamNote }, status);
}
