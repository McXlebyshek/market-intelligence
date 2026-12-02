import type { Config } from '../core/config.js';
import { correlation, isNum } from '../core/math.js';
import type { Quote } from '../core/types.js';
import { atrSeries } from '../analytics/indicators.js';
import { eventsFor, quoteRow, setupsFor } from '../research/shared.js';
import type { Cell } from '../quality/io.js';
import { renderPng, svgChart } from '../reporting/charts.js';
import { DISCLAIMER, syntheticBanner, writeCommon, writePrompts } from '../reporting/common.js';
import { fmtPct, mdTable, rnd, type ReportWriter } from '../reporting/writer.js';
import type { Analysis, CompanyRow } from '../screening/pipeline.js';
import { runDarvas } from '../strategies/darvas.js';
import { swings } from '../strategies/others.js';
import type { Db } from '../storage/db.js';
import type { PositionState } from './ledger.js';
import { dec, orderFee, proposeLongStop } from './risk.js';

export type ReviewAction = 'HOLD' | 'RAISE_STOP' | 'REDUCE_REVIEW' | 'EXIT_REVIEW' | 'ADD_REVIEW' | 'CHECK_BROKER' | 'WAIT' | 'INSUFFICIENT_DATA';

export interface StopProposal {
  position_id: string;
  symbol: string;
  policy: string;
  reference_level: number | null;
  candidate: number | null;
  confirmed_stop: number | null;
  proposed: number | null;
  action: string;
  reason: string;
  mark: number | null;
  distance_to_mark_pct: number | null;
  risk_before: number | null;
  risk_after: number | null;
  gap_scenario_loss: number | null;
}

export interface PositionReview {
  pos: PositionState;
  row: CompanyRow | undefined;
  mark: number | null;
  mark_source: string;
  unrealized: number | null;
  open_risk: number | null;
  original_risk: number | null;
  r_multiple: number | null;
  action: ReviewAction;
  urgency: 'BEFORE_NEXT_SESSION' | 'TODAY_IF_MARKET_OPEN' | 'SCHEDULED_REVIEW' | 'MONITOR';
  reasons: string[];
  proposals: StopProposal[];
  flags: string[];
}

/** Compute stop proposals for a long position. Levels on the as_of raw scale; never lower than the confirmed stop. */
export function stopProposals(pos: PositionState, row: CompanyRow, mark: number | null, cfg: Config): StopProposal[] {
  const s = row.series;
  if (!s || s.adj.length < 30) return [];
  const atr = atrSeries(s.adj, 14);
  const a = atr[atr.length - 1] ?? null;
  const entryDate = pos.opened_at.slice(0, 10);
  const sinceIdx = s.dates.findIndex((d) => d >= entryDate);
  const confirmed = pos.confirmed_stop ? pos.confirmed_stop.toNumber() : null;
  const qty = pos.qty.toNumber();
  const out: StopProposal[] = [];
  const mk = (policy: string, ref: number | null, cand: number | null): StopProposal => {
    const p = proposeLongStop(confirmed, cand, mark);
    const riskOf = (stop: number | null) => (stop !== null && mark !== null ? Math.max(0, (mark - stop) * qty) : null);
    return {
      position_id: pos.position_id,
      symbol: pos.symbol,
      policy,
      reference_level: rnd(ref),
      candidate: rnd(cand),
      confirmed_stop: confirmed,
      proposed: rnd(p.proposed),
      action: p.action,
      reason: p.reason,
      mark,
      distance_to_mark_pct: p.proposed !== null && mark ? rnd(p.proposed / mark - 1, 5) : null,
      risk_before: rnd(riskOf(confirmed), 2),
      risk_after: rnd(riskOf(p.proposed), 2),
      gap_scenario_loss: p.proposed !== null && mark !== null ? rnd((mark - p.proposed * (1 - cfg.risk.gap_stress_pct)) * qty, 2) : null,
    };
  };
  if (a === null) return [];
  // 1) newest Darvas box confirmed after entry: bottom - buffer
  const t = runDarvas(s.adj, cfg.strategies.darvas);
  const box = [...t.boxes].reverse().find((b) => b.confirmed_date >= entryDate);
  out.push(mk('darvas_box_bottom', box?.bottom ?? null, box ? box.bottom - cfg.strategies.darvas.stop_buffer_atr * a : null));
  // 2) last confirmed swing low after entry - buffer
  const sw = swings(s.adj, cfg.strategies.swing_right_bars);
  const low = [...sw.lows].reverse().find((l) => sinceIdx >= 0 && l.idx >= sinceIdx);
  out.push(mk('swing_low', low?.price ?? null, low ? low.price - 0.1 * a : null));
  // 3) Chandelier: highest high since entry - k * ATR14
  const hh = sinceIdx >= 0 ? Math.max(...s.adj.slice(sinceIdx).map((b) => b.high)) : null;
  out.push(mk(`chandelier_${cfg.strategies.chandelier_k}atr`, hh, hh !== null ? hh - cfg.strategies.chandelier_k * a : null));
  return out;
}

export function reviewPosition(pos: PositionState, row: CompanyRow | undefined, quote: Quote | undefined, a: Analysis, cfg: Config, nowIso: string, splitSinceEntry: boolean): PositionReview {
  const reasons: string[] = [];
  const flags: string[] = [];
  const q = quoteRow(quote, pos.symbol, nowIso, cfg);
  let mark: number | null = null;
  let markSource = 'NONE';
  if (q.status === 'FRESH' && isNum(q.last_trade_price)) {
    mark = q.last_trade_price as number;
    markSource = `last_trade ${q.feed}`;
  } else if (row?.last_close_raw) {
    mark = row.last_close_raw;
    markSource = `last close ${row.last_bar_date}`;
    if (q.status !== 'MARKET_CLOSED_NOT_EXECUTION_READY' && q.status !== 'SYNTHETIC') flags.push('QUOTE_NOT_FRESH');
  }
  const qty = pos.qty;
  const exitFee = mark !== null ? orderFee(qty, dec(mark), cfg.risk.fees) : null;
  const unreal = mark !== null && pos.avg_entry ? qty.mul(mark).minus(pos.cost_basis).minus(exitFee ?? 0).toNumber() : null;
  const confirmed = pos.confirmed_stop?.toNumber() ?? null;
  const openRisk = mark !== null && confirmed !== null ? Math.max(0, qty.mul(mark - confirmed).plus(exitFee ?? 0).toNumber()) : null;
  const passStop = Number(pos.passport.initial_stop_candidate ?? NaN);
  const origRisk = pos.avg_entry && isNum(passStop) ? qty.mul(pos.avg_entry.minus(passStop)).toNumber() : null;
  const r = unreal !== null && origRisk && origRisk > 0 ? unreal / origRisk : null;
  const proposals = row && mark !== null ? stopProposals(pos, row, mark, cfg) : [];
  let action: ReviewAction;
  let urgency: PositionReview['urgency'] = 'SCHEDULED_REVIEW';
  if (!row || !row.series) {
    action = 'INSUFFICIENT_DATA';
    reasons.push('NO_PRICE_DATA');
    urgency = 'BEFORE_NEXT_SESSION';
  } else if (splitSinceEntry) {
    action = 'CHECK_BROKER';
    reasons.push('CORPORATE_ACTION_SINCE_ENTRY: confirm adjusted quantity/stop with broker and record an adjustment');
    urgency = 'BEFORE_NEXT_SESSION';
  } else if (pos.stop_status !== 'CONFIRMED' || confirmed === null) {
    action = 'CHECK_BROKER';
    reasons.push(`BROKER_STOP_${pos.stop_status}`);
    urgency = 'BEFORE_NEXT_SESSION';
  } else if (mark !== null && mark <= confirmed) {
    action = 'EXIT_REVIEW';
    reasons.push('PRICE_AT_OR_BELOW_CONFIRMED_STOP: verify whether the broker stop filled; record the fill');
    urgency = 'BEFORE_NEXT_SESSION';
  } else {
    const p = row.price!;
    const weak = p.above_sma50 === false && (p.rs_63 ?? 0) < 0;
    const breakdown = p.above_sma200 === false && (p.rs_126 ?? 0) < 0;
    const downVol = (p.gap_last ?? 0) < -0.03 && (p.rvol20 ?? 0) >= 1.5;
    const raise = proposals.find((x) => x.action === 'RAISE_STOP');
    const setups = setupsFor(row, a, cfg, 'UNKNOWN');
    const newBreakout = setups.find((z) => z.strategy_id === 'darvas' && z.status === 'TRIGGERED');
    if (breakdown) {
      action = 'EXIT_REVIEW';
      reasons.push('BELOW_SMA200_AND_NEGATIVE_RS126');
      urgency = 'TODAY_IF_MARKET_OPEN';
    } else if (weak || downVol) {
      action = 'REDUCE_REVIEW';
      if (weak) reasons.push('BELOW_SMA50_AND_NEGATIVE_RS63');
      if (downVol) reasons.push('GAP_DOWN_ON_HIGH_VOLUME');
      urgency = 'TODAY_IF_MARKET_OPEN';
    } else if (raise) {
      action = 'RAISE_STOP';
      reasons.push(`${raise.policy}: ${raise.confirmed_stop} -> ${raise.proposed}`);
      urgency = 'SCHEDULED_REVIEW';
    } else if (newBreakout && (r ?? 0) > 1) {
      action = 'ADD_REVIEW';
      reasons.push('NEW_DARVAS_BREAKOUT_AFTER_ENTRY (check total risk, cash, sector cap; never average down)');
    } else {
      action = 'HOLD';
      reasons.push('NO_RULE_TRIGGERED');
      urgency = 'MONITOR';
    }
  }
  return { pos, row, mark, mark_source: markSource, unrealized: unreal, open_risk: openRisk, original_risk: origRisk, r_multiple: r, action, urgency, reasons, proposals, flags };
}

export async function writePortfolioReport(
  w: ReportWriter,
  db: Db,
  cfg: Config,
  a: Analysis,
  x: { positions: PositionState[]; quotes: Map<string, Quote>; nowIso: string; profile: string; mode: 'paper' | 'real' | 'all'; streamNote: string | null; sinceLastReview: string | null },
): Promise<string> {
  const rowsBy = new Map(a.rows.map((r) => [r.instrument_id, r]));
  const rowsBySym = new Map(a.rows.map((r) => [r.symbol, r]));
  const open = x.positions.filter((p) => p.status === 'OPEN');
  // closed since the last review = closing fill RECORDED after the previous portfolio run
  const closedRecent = x.positions.filter((p) => p.status === 'CLOSED' && (!x.sinceLastReview || p.fills.some((f) => f.side === 'SELL' && f.recorded_at.replace('T', ' ').replace('Z', '') >= x.sinceLastReview!.slice(0, 19))));
  const reviews: PositionReview[] = [];
  for (const p of open) {
    const row = (p.instrument_id ? rowsBy.get(p.instrument_id) : undefined) ?? rowsBySym.get(p.symbol);
    const splits = row ? (await db.all(`SELECT 1 FROM corporate_actions WHERE instrument_id = $1 AND type IN ('SPLIT','MERGER','DELISTING','SYMBOL_CHANGE') AND effective_date > $2::DATE AND effective_date <= $3::DATE`, [row.instrument_id, p.opened_at.slice(0, 10), a.asOf])).length > 0 : false;
    reviews.push(reviewPosition(p, row, x.quotes.get(p.symbol), a, cfg, x.nowIso, splits));
  }
  // positions.csv
  w.csv(
    'positions.csv',
    [...reviews.map((rv) => ({ position_id: rv.pos.position_id, mode: rv.pos.mode, symbol: rv.pos.symbol, status: rv.pos.status, opened_at: rv.pos.opened_at, qty: rv.pos.qty.toString(), avg_entry_incl_fees: rv.pos.avg_entry?.toFixed(4) ?? null, mark: rv.mark, mark_source: rv.mark_source, unrealized_pnl_after_exit_fee: rnd(rv.unrealized, 2), realized_pnl: rv.pos.realized_pnl.toFixed(2), fees_total: rv.pos.fees_total.toFixed(2), confirmed_stop: rv.pos.confirmed_stop?.toString() ?? null, broker_stop_status: rv.pos.stop_status, stop_confirmed_at: rv.pos.stop_confirmed_at, open_risk_to_stop: rnd(rv.open_risk, 2), original_risk: rnd(rv.original_risk, 2), r_multiple: rnd(rv.r_multiple, 3), action: rv.action, urgency: rv.urgency, reasons: rv.reasons.join(';'), flags: rv.flags.join(';'), sector: rv.row?.sector ?? null })), ...closedRecent.map((p) => ({ position_id: p.position_id, mode: p.mode, symbol: p.symbol, status: p.status, opened_at: p.opened_at, qty: '0', realized_pnl: p.realized_pnl.toFixed(2), fees_total: p.fees_total.toFixed(2), action: 'CLOSED', closed_at: p.closed_at }))] as Record<string, Cell>[],
    'All open positions incl. losers and stale; positions closed since last review',
    ['position_id', 'mode', 'symbol', 'status', 'opened_at', 'qty', 'avg_entry_incl_fees', 'mark', 'mark_source', 'unrealized_pnl_after_exit_fee', 'realized_pnl', 'fees_total', 'confirmed_stop', 'broker_stop_status', 'stop_confirmed_at', 'open_risk_to_stop', 'original_risk', 'r_multiple', 'action', 'urgency', 'reasons', 'flags', 'sector', 'closed_at'],
  );
  w.csv(
    'transactions_redacted.csv',
    x.positions.flatMap((p) => p.fills.map((f) => ({ position_id: p.position_id, mode: p.mode, symbol: p.symbol, external_id_hash: f.external_id.slice(0, 3) + '…', side: f.side, kind: f.kind, qty: f.qty, price: f.price, fees: f.fees, effective_at: f.effective_at }))),
    'Ledger transactions (no account numbers; ids truncated)',
  );
  w.csv('stop_proposals.csv', reviews.flatMap((rv) => rv.proposals) as unknown as Record<string, Cell>[], 'Deterministic stop proposals (NOT broker orders; confirm manually, then position:stop)');
  w.csv('quotes.csv', open.map((p) => quoteRow(x.quotes.get(p.symbol), p.symbol, x.nowIso, cfg)), `Quotes${x.streamNote ? ` (${x.streamNote})` : ''}`);
  // thesis comparison: original metrics vs previous system review vs now
  const thesisRows: Record<string, Cell>[] = [];
  for (const rv of reviews) {
    const prev = await db.one(`SELECT payload FROM reviews WHERE position_id = $1 AND source = 'SYSTEM' ORDER BY created_at DESC LIMIT 1`, [rv.pos.position_id]);
    const prevP = prev ? (typeof prev.payload === 'string' ? JSON.parse(prev.payload) : prev.payload) : {};
    const orig = (rv.pos.passport.original_metrics ?? {}) as Record<string, unknown>;
    const now: Record<string, number | null> = {
      close_raw: rv.row?.last_close_raw ?? null,
      rs_126: rv.row?.price?.rs_126 ?? null,
      rs_percentile: rv.row?.rs_percentile ?? null,
      revenue_yoy: rv.row?.fund?.revenue_yoy ?? null,
      operating_margin_ttm: rv.row?.fund?.operating_margin_ttm ?? null,
      dilution_yoy: rv.row?.fund?.dilution_yoy ?? null,
      ps_ttm: rv.row?.val?.ps_ttm ?? null,
      drawdown_from_peak: rv.row?.price?.drawdown_from_peak ?? null,
      atr_pct: rv.row?.price?.atr_pct ?? null,
    };
    for (const k of Object.keys(now)) thesisRows.push({ position_id: rv.pos.position_id, symbol: rv.pos.symbol, metric: k, at_entry: (orig[k] as Cell) ?? null, previous_review: (prevP[k] as Cell) ?? null, now: rnd(now[k], 5) });
    thesisRows.push({ position_id: rv.pos.position_id, symbol: rv.pos.symbol, metric: 'invalidation_conditions', at_entry: JSON.stringify(rv.pos.passport.invalidation ?? []), previous_review: null, now: 'evaluate manually / AI 08 (status realized|pending|weakened|invalidated|unknown)' });
    await db.run(`INSERT INTO reviews VALUES ($1, NULL, $2, 'SYSTEM', $3::JSON, now())`, [`${w.runId}:${rv.pos.position_id}`, rv.pos.position_id, JSON.stringify(now)]);
  }
  w.csv('thesis_comparison.csv', thesisRows, 'Original (immutable passport) vs previous review vs now');
  // risk & stress
  const equity = cfg.risk.account_equity;
  const exposure = reviews.reduce((t, rv) => t + (rv.mark ?? 0) * rv.pos.qty.toNumber(), 0);
  const bySector = new Map<string, number>();
  for (const rv of reviews) bySector.set(rv.row?.sector ?? 'Unknown', (bySector.get(rv.row?.sector ?? 'Unknown') ?? 0) + (rv.mark ?? 0) * rv.pos.qty.toNumber());
  const riskRows: Record<string, Cell>[] = reviews.map((rv) => ({ scope: 'position', key: rv.pos.symbol, exposure: rnd((rv.mark ?? 0) * rv.pos.qty.toNumber(), 2), exposure_pct_equity: equity ? rnd(((rv.mark ?? 0) * rv.pos.qty.toNumber()) / equity, 4) : null, open_risk_to_stop: rnd(rv.open_risk, 2), gap_stress_loss: rv.mark !== null && rv.pos.confirmed_stop ? rnd((rv.mark - rv.pos.confirmed_stop.toNumber() * (1 - cfg.risk.gap_stress_pct)) * rv.pos.qty.toNumber(), 2) : 'UNKNOWN_NO_CONFIRMED_STOP', note: rv.pos.confirmed_stop ? '' : 'loss bounded only by your actions: no confirmed stop' }));
  for (const [sec, v] of bySector) riskRows.push({ scope: 'sector', key: sec, exposure: rnd(v, 2), exposure_pct_equity: equity ? rnd(v / equity, 4) : null, open_risk_to_stop: null, gap_stress_loss: null, note: equity && v / equity > cfg.risk.sector_theme_cap_pct ? 'ABOVE_SECTOR_CAP' : '' });
  const totalOpenRisk = reviews.reduce((t, rv) => t + (rv.open_risk ?? 0), 0);
  riskRows.push({ scope: 'portfolio', key: 'total', exposure: rnd(exposure, 2), exposure_pct_equity: equity ? rnd(exposure / equity, 4) : null, open_risk_to_stop: rnd(totalOpenRisk, 2), gap_stress_loss: null, note: equity && totalOpenRisk / equity > cfg.risk.portfolio_open_risk_cap_pct ? 'ABOVE_OPEN_RISK_CAP' : '' });
  // correlations (60 and 252 obs)
  for (let i = 0; i < reviews.length; i++)
    for (let j = i + 1; j < reviews.length; j++) {
      const ra = reviews[i]!.row?.series;
      const rb = reviews[j]!.row?.series;
      if (!ra || !rb) continue;
      const mapB = new Map(rb.dates.map((d, k) => [d, k]));
      const xs: number[] = [];
      const ys: number[] = [];
      for (let k = 1; k < ra.dates.length; k++) {
        const kb = mapB.get(ra.dates[k]!);
        if (kb === undefined || kb < 1) continue;
        xs.push(ra.adj[k]!.close / ra.adj[k - 1]!.close - 1);
        ys.push(rb.adj[kb]!.close / rb.adj[kb - 1]!.close - 1);
      }
      for (const n of [60, 252]) riskRows.push({ scope: `correlation_${n}`, key: `${reviews[i]!.pos.symbol}~${reviews[j]!.pos.symbol}`, exposure: null, exposure_pct_equity: null, open_risk_to_stop: null, gap_stress_loss: null, note: `corr=${rnd(correlation(xs.slice(-n), ys.slice(-n), Math.min(20, n)), 3) ?? 'n/a'} sample=${Math.min(n, xs.length)}` });
    }
  w.csv('risk_stress.csv', riskRows, 'Exposure, open risk, gap stress, sector concentration, correlations');
  const ev: Record<string, Cell>[] = [];
  for (const rv of reviews) if (rv.row) ev.push(...(await eventsFor(db, rv.row, a.asOf)));
  w.csv('events.csv', ev, 'Events for held positions (estimated dates marked)');
  const hist = await db.all(`SELECT review_id, position_id, source, created_at::VARCHAR AS created_at, payload FROM reviews WHERE source <> 'SYSTEM' ORDER BY created_at DESC LIMIT 50`);
  w.md('reviews_history.md', [`# История ревизий (AI/владелец), последние ${hist.length}`, '', ...hist.map((h) => `## ${h.created_at} · ${h.source} · ${h.position_id ?? '-'}\n\n\`\`\`json\n${typeof h.payload === 'string' ? h.payload : JSON.stringify(h.payload, null, 2)}\n\`\`\``)].join('\n'), 'Imported AI/owner reviews (opinions, not data)');
  for (const rv of reviews) {
    const s = rv.row?.series;
    if (!s) continue;
    const from = Math.max(0, s.dates.findIndex((d) => d >= rv.pos.opened_at.slice(0, 10)) - 60);
    const hl = [rv.pos.confirmed_stop ? { y: rv.pos.confirmed_stop.toNumber(), label: `confirmed stop ${rv.pos.confirmed_stop}`, color: '#b03a48' } : null, rv.pos.avg_entry ? { y: rv.pos.avg_entry.toNumber(), label: `avg entry ${rv.pos.avg_entry.toFixed(2)}`, color: '#1f5fbf' } : null, ...rv.proposals.filter((p) => p.action === 'RAISE_STOP').map((p) => ({ y: p.proposed!, label: `proposal ${p.policy} ${p.proposed}`, color: '#6a4c93' }))].filter(Boolean) as { y: number; label: string; color?: string }[];
    w.binary(`charts/${rv.pos.symbol}.png`, renderPng(svgChart({ title: `${rv.pos.symbol} (${rv.pos.mode}) since entry`, subtitle: `as_of ${a.asOf} · raw scale as of ${a.asOf} · proposals are not orders`, dates: s.dates.slice(from), lines: [{ name: 'close', values: s.adj.slice(from).map((b) => b.close) }], hlines: hl, yLabel: 'USD', markers: [{ date: s.dates.find((d) => d >= rv.pos.opened_at.slice(0, 10)) ?? '', label: 'entry' }] })), 'png', `${rv.pos.symbol} position chart`);
  }
  const urgent = reviews.filter((rv) => ['CHECK_BROKER', 'EXIT_REVIEW', 'INSUFFICIENT_DATA'].includes(rv.action));
  w.md(
    'portfolio_summary.md',
    [
      `# Обзор портфеля (${x.mode}) — ${a.asOf}`,
      syntheticBanner(cfg),
      DISCLAIMER,
      '',
      urgent.length ? `## ⚠ Срочные проверки у брокера\n${urgent.map((u) => `- **${u.pos.symbol}** ${u.action}: ${u.reasons.join('; ')}`).join('\n')}` : '## Срочных проверок по правилам нет',
      '',
      mdTable(['позиция', 'режим', 'qty', 'mark', 'P&L', 'R', 'стоп (брокер)', 'действие', 'срочность'], reviews.map((rv) => [rv.pos.symbol, rv.pos.mode, rv.pos.qty.toString(), rv.mark, rnd(rv.unrealized, 2), rnd(rv.r_multiple, 2), `${rv.pos.confirmed_stop?.toString() ?? '—'} (${rv.pos.stop_status})`, rv.action, rv.urgency])),
      '',
      `Экспозиция: ${rnd(exposure, 2)}${equity ? ` (${fmtPct(exposure / equity)})` : ''}; открытый риск до стопов: ${rnd(totalOpenRisk, 2)}; закрытых с прошлого обзора: ${closedRecent.length}.`,
      '',
      '- Предложения стопа НЕ меняют подтвержденный стоп. После ручного изменения у брокера: `npm run position:stop -- --file user/stop-confirmation.json`.',
      '- Стоп брокера может исполниться хуже при гэпе/остановке торгов; stop-limit может не исполниться.',
      '- Скрипт не мониторит рынок, пока выключен.',
    ].join('\n'),
    'Portfolio summary with urgent broker checks first',
  );
  const files = ['manifest.json', 'sources.csv', 'data_quality.md', 'portfolio_summary.md', 'positions.csv', 'thesis_comparison.csv', 'stop_proposals.csv', 'quotes.csv', 'events.csv', 'risk_stress.csv', 'reviews_history.md', 'transactions_redacted.csv', 'charts/'];
  writePrompts(
    w,
    [
      { id: '08_portfolio', file: '08_portfolio.md', files: [...files, '(исходные паспорта и свежие досье)'], tickers: open.map((p) => p.symbol) },
      { id: '09_emergency', file: '09_emergency.md', files: ['quotes.csv', 'positions.csv', 'thesis_comparison.csv', 'stop_proposals.csv', 'events.csv', '(описание события и первоисточник)'], tickers: open.map((p) => p.symbol), ticker: urgent[0]?.pos.symbol },
    ],
    { runId: w.runId, asOf: a.asOf },
  );
  const status = urgent.some((u) => u.action === 'INSUFFICIENT_DATA') ? 'PARTIAL' : 'COMPLETE';
  await writeCommon(
    w,
    { cfg, db, runId: w.runId, asOf: a.asOf, reportType: 'portfolio', feeds: [...new Set([...a.feeds, ...[...x.quotes.values()].map((q) => q.feed)])], priceAdjustment: 'raw prices for ledger/stops; technical levels on as_of scale', coverage: { open_positions: open.length, closed_since_last_review: closedRecent.length, urgent: urgent.length }, status, qualityLines: [`- Открытых позиций: ${open.length}; все включены, в т.ч. убыточные и со старыми данными.`, `- ${x.streamNote ?? 'REST snapshot / fixture'}`, '- Фактические позиции — из ручного журнала; сверяйте с выпиской брокера.'], readmeLines: ['Начните с `portfolio_summary.md` (срочные проверки первыми).'] },
    [{ title: 'Пакет для 08_portfolio', files: files.filter((f) => !f.endsWith('/')).concat(['prompts/08_portfolio.md']) }],
  );
  return w.finalize({ created_at: new Date().toISOString(), as_of: a.asOf, profile: x.profile, mode: cfg.mode, ledger_mode: x.mode, positions: open.map((p) => p.position_id) }, status);
}
