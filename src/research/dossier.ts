import type { Config } from '../core/config.js';
import { isNum } from '../core/math.js';
import { annualTable, quarterTable } from '../analytics/fundamentals.js';
import { sma } from '../analytics/indicators.js';
import { valuationHistory } from '../analytics/valuation-history.js';
import { aggregate } from '../normalization/prices.js';
import type { Quote } from '../core/types.js';
import type { Cell } from '../quality/io.js';
import { renderPng, svgChart } from '../reporting/charts.js';
import { DISCLAIMER, syntheticBanner, writeCommon, writePrompts } from '../reporting/common.js';
import { companyCompactRow } from '../reporting/market-report.js';
import { fmtNum, fmtPct, mdTable, rnd, type ReportWriter } from '../reporting/writer.js';
import type { Analysis, CompanyRow } from '../screening/pipeline.js';
import { runDarvas } from '../strategies/darvas.js';
import { summarizeSetups } from '../strategies/index.js';
import type { Db } from '../storage/db.js';
import { eventsFor, quoteRow, setupsFor } from './shared.js';

const METRICS = ['revenue', 'gross_profit', 'operating_income', 'net_income', 'eps_diluted', 'cfo', 'capex', 'diluted_shares_wavg'] as const;

export async function writeDossier(w: ReportWriter, db: Db, cfg: Config, a: Analysis, row: CompanyRow, regime: 'SUPPORTIVE' | 'MIXED' | 'WEAK' | 'UNKNOWN', quote: Quote | undefined, nowIso: string): Promise<{ files: string[]; summary: Record<string, Cell> }> {
  const dir = row.symbol;
  const files: string[] = [];
  const add = (f: string) => files.push(`${dir}/${f}`);
  const s = row.series;
  // fundamentals
  const q = quarterTable(row.pit).slice(-20);
  const yr = annualTable(row.pit).slice(-10);
  const lin = new Map(row.pit.map((p) => [`${p.metric}|${p.period_end}|${p.fiscal_period === 'FY' ? 'FY' : 'Q'}`, p]));
  const qRows = q.map((r) => {
    const o: Record<string, Cell> = { period_end: r.period_end, fiscal_period: r.fiscal_period, available_from: r.available_at };
    for (const m of METRICS) o[m] = rnd(r.values[m] ?? null, 4);
    o.quality = METRICS.map((m) => lin.get(`${m}|${r.period_end}|Q`)?.quality).filter(Boolean).includes('DERIVED') ? 'INCLUDES_DERIVED' : 'REPORTED';
    o.lineage_revenue = lin.get(`revenue|${r.period_end}|Q`)?.lineage ?? null;
    return o;
  });
  w.csv(`${dir}/fundamentals_quarterly.csv`, qRows, `${row.symbol} discrete quarters (PIT as of ${a.asOf})`);
  add('fundamentals_quarterly.csv');
  w.csv(
    `${dir}/fundamentals_annual.csv`,
    yr.map((r) => {
      const o: Record<string, Cell> = { period_end: r.period_end, available_from: r.available_at };
      for (const m of METRICS) o[m] = rnd(r.values[m] ?? null, 4);
      o.lineage_revenue = lin.get(`revenue|${r.period_end}|FY`)?.lineage ?? null;
      return o;
    }),
    `${row.symbol} annual (PIT)`,
  );
  add('fundamentals_annual.csv');
  const vh = valuationHistory(row, 10);
  w.csv(`${dir}/valuation_history.csv`, vh.map((v) => ({ ...v, market_cap: rnd(v.market_cap, 0), ps_ttm: rnd(v.ps_ttm, 3), pe_ttm: rnd(v.pe_ttm, 3), ev_sales_proxy: rnd(v.ev_sales_proxy, 3), fcf_yield: rnd(v.fcf_yield, 5), revenue_ttm: rnd(v.revenue_ttm, 0), revenue_yoy: rnd(v.revenue_yoy, 5) })), `${row.symbol} month-end PIT valuation`);
  add('valuation_history.csv');
  // prices
  if (s) {
    const n = s.adj.length;
    const from = Math.max(0, n - 504);
    w.csv(
      `${dir}/price_daily.csv`,
      s.adj.slice(from).map((b, k) => {
        const raw = s.raw[from + k]!;
        return { date: b.date, open_adj: rnd(b.open), high_adj: rnd(b.high), low_adj: rnd(b.low), close_adj: rnd(b.close), volume_adj: Math.round(b.volume), close_raw: raw.close, split_factor_to_asof: rnd(s.factorAt(b.date), 6), total_return_index: s.tr ? rnd(s.tr[from + k]!, 6) : null };
      }),
      `${row.symbol} daily, last ${n - from} sessions; adj = split-adjusted to as_of scale`,
    );
    add('price_daily.csv');
    const wk = aggregate(s.adj, 'W').slice(-260);
    w.csv(`${dir}/price_weekly.csv`, wk.map((b) => ({ week: b.period, last_session: b.date, open_adj: rnd(b.open), high_adj: rnd(b.high), low_adj: rnd(b.low), close_adj: rnd(b.close), volume_adj: Math.round(b.volume), sessions: b.sessions })), `${row.symbol} weekly (5y)`);
    add('price_weekly.csv');
    const mo = aggregate(s.adj, 'M');
    w.csv(`${dir}/price_monthly.csv`, mo.map((b) => ({ month: b.period, last_session: b.date, open_adj: rnd(b.open), high_adj: rnd(b.high), low_adj: rnd(b.low), close_adj: rnd(b.close), volume_adj: Math.round(b.volume), sessions: b.sessions })), `${row.symbol} monthly (full history)`);
    add('price_monthly.csv');
  }
  // setups + events
  const setups = setupsFor(row, a, cfg, regime);
  const summary = summarizeSetups(setups);
  w.json(`${dir}/setups.json`, { as_of: a.asOf, summary, setups }, `${row.symbol} strategy results (independent, not averaged)`);
  add('setups.json');
  const events = await eventsFor(db, row, a.asOf);
  if (s) {
    const t = runDarvas(s.adj, cfg.strategies.darvas);
    for (const e of t.events.slice(-10)) events.push({ symbol: row.symbol, date: e.date, type: `DARVAS_${e.type}`, status: 'COMPUTED', detail: `box ${rnd(e.box.bottom)}-${rnd(e.box.top)} confirmed ${e.box.confirmed_date}; vol_confirmed=${e.volume_confirmed}`, source: 'darvas-1.0' });
  }
  w.csv(`${dir}/events.csv`, events, `${row.symbol} filings, corporate actions, computed events, estimated next report`);
  add('events.csv');
  // peers: same sector, primary class, nearest by market cap
  const peers = a.rows
    .filter((r) => r.sector === row.sector && r.primary_class && r.instrument_id !== row.instrument_id && r.type !== 'ETF' && r.branch !== 'EXCLUDED')
    .sort((x, y) => Math.abs(Math.log((x.val?.market_cap ?? 1) / (row.val?.market_cap ?? 1))) - Math.abs(Math.log((y.val?.market_cap ?? 1) / (row.val?.market_cap ?? 1))) || x.symbol.localeCompare(y.symbol))
    .slice(0, 8);
  w.csv(`${dir}/peers.csv`, [row, ...peers].map((r) => ({ is_subject: r === row, ...companyCompactRow(r, undefined, null) })), `${row.symbol} sector peers (SIC/fixture sector; not a licensed peer set)`);
  add('peers.csv');
  w.json(`${dir}/features.json`, { as_of: a.asOf, price: row.price, fundamentals: row.fund, valuation: row.val, rs_percentile: row.rs_percentile, branch: row.branch, reasons: row.reasons, flags: row.flags, return_basis: row.return_basis }, `${row.symbol} feature values (feature dictionary fv1)`);
  add('features.json');
  const qr = quoteRow(quote, row.symbol, nowIso, cfg);
  w.json(`${dir}/snapshot.json`, { generated_at: nowIso, quote: qr, raw: quote ?? null }, `${row.symbol} quote snapshot`);
  add('snapshot.json');
  // chart
  if (s && s.adj.length > 30) {
    const tail = Math.max(0, s.adj.length - 252);
    const c = s.adj.map((b) => b.close);
    const s50 = sma(c, 50);
    const s200 = sma(c, 200);
    const d = setups.find((x) => x.strategy_id === 'darvas');
    const hl: { y: number; label: string; color?: string }[] = [];
    if (d?.resistance) hl.push({ y: d.resistance, label: `box top ${d.resistance}` });
    if (d?.support) hl.push({ y: d.support, label: `box bottom ${d.support}`, color: '#2e8b57' });
    const stop = d?.initial_stop_candidates[0];
    if (stop) hl.push({ y: stop.price, label: `stop cand ${stop.price}`, color: '#6a4c93' });
    w.binary(
      `${dir}/charts/price.png`,
      renderPng(
        svgChart({
          title: `${row.symbol}: close (split-adjusted to ${a.asOf} scale), SMA50/200, Darvas levels`,
          subtitle: `feed ${a.feeds.join('+')} · data: ${dir}/price_daily.csv · levels from setups.json (computed, not advice)`,
          dates: s.dates.slice(tail),
          lines: [{ name: 'close adj', values: c.slice(tail) }, { name: 'SMA50', values: s50.slice(tail) }, { name: 'SMA200', values: s200.slice(tail), dashed: true }],
          hlines: hl,
          yLabel: 'USD',
          bars: { values: s.adj.slice(tail).map((b) => b.volume), label: 'volume (split-adjusted shares)' },
        }),
      ),
      'png',
      `${row.symbol} chart`,
    );
    add('charts/price.png');
  }
  // overview
  const f = row.fund;
  const p = row.price;
  const hist = s ? s.adj.length : 0;
  w.md(
    `${dir}/overview.md`,
    [
      `# ${row.symbol} — ${row.name}`,
      syntheticBanner(cfg),
      DISCLAIMER,
      '',
      mdTable(
        ['поле', 'значение'],
        [
          ['instrument_id / issuer_id / CIK', `${row.instrument_id} / ${row.issuer_id ?? 'н/д'} / ${row.cik ?? 'н/д'}`],
          ['биржа / тип / класс', `${row.exchange} / ${row.type} / ${row.share_class ?? '-'}`],
          ['сектор (источник)', `${row.sector} (${row.sector_source})`],
          ['ветка вселенной', `${row.branch} ${row.reasons.join(', ')}`],
          ['флаги', row.flags.join(', ') || '-'],
          ['история', `${hist} сессий${hist < 252 ? ' — КОРОТКАЯ ИСТОРИЯ, сравнения ограничены' : ''}`],
          ['последняя сессия / close raw', `${row.last_bar_date ?? 'н/д'} / ${row.last_close_raw ?? 'н/д'}`],
          ['доходность 63/126/252', `${fmtPct(p?.ret_63)} / ${fmtPct(p?.ret_126)} / ${fmtPct(p?.ret_252)} (${row.return_basis})`],
          ['RS 63/126/252 vs бенчмарк', `${fmtPct(p?.rs_63)} / ${fmtPct(p?.rs_126)} / ${fmtPct(p?.rs_252)}; перцентиль ${fmtPct(row.rs_percentile, 0)}`],
          ['до 52w high / ATR% / RVOL20', `${fmtPct(p?.dist_52w_high)} / ${fmtPct(p?.atr_pct)} / ${p?.rvol20?.toFixed(2) ?? 'н/д'}`],
          ['выручка YoY / ускорение', `${fmtPct(f?.revenue_yoy)} / ${fmtPct(f?.revenue_accel)}`],
          ['EPS YoY / переход', `${fmtPct(f?.eps_yoy)} / ${f?.eps_transition ?? 'н/д'}`],
          ['опер. маржа TTM / Δ YoY', `${fmtPct(f?.operating_margin_ttm)} / ${fmtPct(f?.operating_margin_change_yoy)}`],
          ['FCF маржа / разводнение YoY', `${fmtPct(f?.fcf_margin_ttm)} / ${fmtPct(f?.dilution_yoy)}`],
          ['чистый долг', fmtNum(f?.net_debt)],
          ['капитализация (основа)', `${fmtNum(row.val?.market_cap)} (${row.val?.market_cap_basis ?? 'н/д'})`],
          ['P/E / P/S / EV/S (proxy) / FCF yield', `${rnd(row.val?.pe_ttm, 1) ?? 'н/д'} / ${rnd(row.val?.ps_ttm, 2) ?? 'н/д'} / ${rnd(row.val?.ev_sales, 2) ?? 'н/д'} / ${fmtPct(row.val?.fcf_yield)}`],
          ['последний отчетный период', `${f?.last_period_end ?? 'н/д'} (доступен с ${f?.last_filed_available ?? 'н/д'})`],
          ['режим рынка', regime],
        ],
      ),
      '',
      `## Технические сценарии (сводка): **${summary.summary}**`,
      summary.conflicts.length ? `Конфликты: ${summary.conflicts.join('; ')}` : '',
      mdTable(
        ['модуль', 'статус', 'trigger', 'support', 'стоп-кандидаты', 'причины', 'риски', 'нет данных'],
        setups.map((x) => [x.strategy_id, x.status, x.trigger, x.support, x.initial_stop_candidates.map((c) => `${c.method}:${c.price}`).join(', '), x.reason_codes.join(', '), x.risk_flags.join(', '), x.missing.join(', ')]),
      ),
      '',
      'Уровни — расчетные гипотезы на шкале цен as_of (split-adjusted = текущая raw-шкала). Хорошая компания ≠ хорошая цена ≠ готовая точка входа. Null/н/д = данных нет, не ноль.',
      '',
      `Котировка: ${qr.status} (${qr.feed ?? 'н/д'}, ${qr.quote_at ?? 'н/д'}).`,
    ].join('\n'),
    `${row.symbol} overview`,
  );
  add('overview.md');
  return {
    files,
    summary: {
      symbol: row.symbol,
      name: row.name,
      branch: row.branch,
      sector: row.sector,
      history_sessions: hist,
      last_bar_date: row.last_bar_date,
      setup_summary: summary.summary,
      quote_status: qr.status as string,
      quarters_available: f?.quarters_available ?? 0,
      rs_percentile: rnd(row.rs_percentile),
      folder: dir,
    },
  };
}

export async function writeResearchReport(w: ReportWriter, db: Db, cfg: Config, a: Analysis, rows: CompanyRow[], unknown: string[], regime: 'SUPPORTIVE' | 'MIXED' | 'WEAK' | 'UNKNOWN', quotes: Map<string, Quote>, nowIso: string, profile: string): Promise<string> {
  const index: Record<string, Cell>[] = [];
  const all: string[] = [];
  for (const r of rows) {
    const d = await writeDossier(w, db, cfg, a, r, regime, quotes.get(r.symbol), nowIso);
    index.push(d.summary);
    all.push(...d.files);
  }
  for (const u of unknown) index.push({ symbol: u, name: null, branch: 'UNKNOWN_TICKER', sector: null, history_sessions: 0, last_bar_date: null, setup_summary: 'INSUFFICIENT_DATA: not in local universe; run data:sync or check ticker', quote_status: null, quarters_available: 0, rs_percentile: null, folder: null });
  w.csv('company_index.csv', index, 'One row per requested ticker (including unknown)');
  const tickers = rows.map((r) => r.symbol);
  const base = ['manifest.json', 'sources.csv', 'data_quality.md', 'company_index.csv'];
  writePrompts(
    w,
    [
      { id: '05_company_research', file: '05_company_research.md', files: [...base, ...tickers.map((t) => `${t}/`), '(результаты 03_synthesis и 04_audit)'], tickers },
      { id: '06_audit', file: '06_audit.md', files: [...base, ...tickers.map((t) => `${t}/`), '(ответ 05_company_research)'], tickers },
    ],
    { runId: w.runId, asOf: a.asOf },
  );
  const status = unknown.length || rows.some((r) => !r.series) ? 'PARTIAL' : 'COMPLETE';
  await writeCommon(
    w,
    {
      cfg,
      db,
      runId: w.runId,
      asOf: a.asOf,
      reportType: 'research',
      feeds: a.feeds,
      priceAdjustment: 'split-adjusted to as_of scale (= current raw scale); close_raw column keeps historical raw prices',
      coverage: { requested: rows.length + unknown.length, found: rows.length, unknown },
      status,
      qualityLines: [
        `- Запрошено: ${rows.length + unknown.length}; найдено: ${rows.length}; неизвестные тикеры: ${unknown.join(', ') || 'нет'}.`,
        ...rows.map((r) => `- ${r.symbol}: история ${r.series?.adj.length ?? 0} сессий; кварталов ${r.fund?.quarters_available ?? 0}; флаги ${r.flags.join(', ') || '-'}`),
        '- RS-перцентиль берется из последнего scan:market с тем же as_of; если его нет — null.',
        '- Даты будущих отчетов — оценка (ESTIMATED), проверить на сайте IR.',
      ],
      readmeLines: ['## Компании', mdTable(['ticker', 'ветка', 'сценарии', 'котировка'], index.map((i) => [i.symbol as string, i.branch as string, i.setup_summary as string, i.quote_status as string])), '', 'Каждая папка тикера: overview.md, fundamentals_*.csv, valuation_history.csv, price_*.csv, events.csv, peers.csv, features.json, setups.json, snapshot.json, charts/.'],
    },
    [
      ...tickers.map((t) => ({ title: `Досье ${t}`, files: all.filter((f) => f.startsWith(`${t}/`) && !f.endsWith('.png')) })),
      { title: 'Графики', files: all.filter((f) => f.endsWith('.png')) },
    ],
  );
  return w.finalize({ created_at: new Date().toISOString(), as_of: a.asOf, profile, mode: cfg.mode, feeds: a.feeds, tickers, unknown, regime }, status);
}

export { isNum };
