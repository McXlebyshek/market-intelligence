import type { Config } from '../core/config.js';
import { isNum, quantile } from '../core/math.js';
import type { Cell } from '../quality/io.js';
import { breadthHistory, historicalContext, macroSummary, marketRegime, sectorAnalysis, seasonality, type Regime } from '../analytics/market.js';
import { drawdownSeries, sma } from '../analytics/indicators.js';
import { valuationHistory, valuationPercentiles } from '../analytics/valuation-history.js';
import type { Analysis, CompanyRow } from '../screening/pipeline.js';
import { runScreens, type Scored, type ScreenResult } from '../screening/screen.js';
import type { Db } from '../storage/db.js';
import { loadMacro } from '../storage/repository.js';
import { DISCLAIMER, syntheticBanner, writeCommon, writePrompts } from './common.js';
import { renderPng, svgChart } from './charts.js';
import { fmtPct, mdTable, ReportWriter, rnd } from './writer.js';

export function companyCompactRow(r: CompanyRow, s: Scored | undefined, batch: string | null): Record<string, Cell> {
  const p = r.price;
  const f = r.fund;
  const v = r.val;
  return {
    symbol: r.symbol,
    name: r.name,
    instrument_id: r.instrument_id,
    issuer_id: r.issuer_id,
    cik: r.cik,
    exchange: r.exchange,
    type: r.type,
    sector: r.sector,
    sector_source: r.sector_source,
    branch: r.branch,
    reasons: r.reasons.join(';'),
    flags: r.flags.join(';'),
    last_bar_date: r.last_bar_date,
    close_raw: rnd(r.last_close_raw, 4),
    return_basis: r.return_basis,
    ret_21: rnd(p?.ret_21),
    ret_63: rnd(p?.ret_63),
    ret_126: rnd(p?.ret_126),
    ret_252: rnd(p?.ret_252),
    rs_63: rnd(p?.rs_63),
    rs_126: rnd(p?.rs_126),
    rs_252: rnd(p?.rs_252),
    rs_accel_21: rnd(p?.rs_accel_21),
    rs_percentile: rnd(r.rs_percentile),
    above_sma50: p?.above_sma50 ?? null,
    above_sma200: p?.above_sma200 ?? null,
    sma200_slope_20: rnd(p?.sma200_slope_20),
    dist_52w_high: rnd(p?.dist_52w_high),
    rvol20: rnd(p?.rvol20, 3),
    vol_robust_z60: rnd(p?.vol_robust_z60, 3),
    median_dollar_vol_20: rnd(p?.median_dollar_vol_20, 0),
    atr_pct: rnd(p?.atr_pct),
    realized_vol_63: rnd(p?.realized_vol_63),
    drawdown_from_peak: rnd(p?.drawdown_from_peak),
    extension_sma50_atr: rnd(p?.extension_sma50_atr, 3),
    history_sessions: p?.history_sessions ?? 0,
    fundamentals_period_end: f?.last_period_end ?? null,
    revenue_yoy: rnd(f?.revenue_yoy),
    revenue_accel: rnd(f?.revenue_accel),
    eps_yoy: rnd(f?.eps_yoy),
    eps_transition: f?.eps_transition ?? null,
    operating_margin_ttm: rnd(f?.operating_margin_ttm),
    operating_margin_change_yoy: rnd(f?.operating_margin_change_yoy),
    fcf_margin_ttm: rnd(f?.fcf_margin_ttm),
    dilution_yoy: rnd(f?.dilution_yoy),
    net_debt: rnd(f?.net_debt, 0),
    market_cap: rnd(v?.market_cap, 0),
    pe_ttm: rnd(v?.pe_ttm, 2),
    ps_ttm: rnd(v?.ps_ttm, 2),
    ev_sales_proxy: rnd(v?.ev_sales, 2),
    fcf_yield: rnd(v?.fcf_yield),
    null_reasons: [...Object.entries(f?.reasons ?? {}), ...Object.entries(v?.reasons ?? {})].map(([k, x]) => `${k}:${x}`).join(';'),
    score_momentum: rnd(s?.sub.momentum),
    score_fundamental: rnd(s?.sub.fundamental),
    score_rs_trend: rnd(s?.sub.rs_trend),
    score_volume: rnd(s?.sub.volume),
    score_valuation: rnd(s?.sub.valuation),
    score_liquidity_risk: rnd(s?.sub.liquidity_risk),
    composite: rnd(s?.composite),
    weight_coverage: rnd(s?.coverage, 3),
    slices: s ? [...s.slices].join(';') : '',
    candidate_batch: batch,
  };
}

function seriesCsv(dates: string[], cols: Record<string, (number | null)[]>): Record<string, Cell>[] {
  return dates.map((d, k) => {
    const o: Record<string, Cell> = { date: d };
    for (const [name, vals] of Object.entries(cols)) o[name] = rnd(vals[k] ?? null, 6);
    return o;
  });
}

export interface MarketReportResult {
  dir: string;
  status: 'COMPLETE' | 'PARTIAL' | 'FAILED';
  screen: ScreenResult;
  regime: Regime;
}

export async function writeMarketReport(db: Db, cfg: Config, a: Analysis, w: ReportWriter, opts: { profile: string; syncIssues: number; nominated?: string[] }): Promise<MarketReportResult> {
  const { asOf } = a;
  const dates = a.benchSeries?.dates ?? [];
  const screen = runScreens(a.rows, cfg, opts.nominated ?? []);
  const scoredBy = new Map(screen.scored.map((s) => [s.row.instrument_id, s]));
  const batchBy = new Map(screen.candidates.map((c) => [c.instrument_id, c.batch_id]));
  const stockRows = a.rows.filter((r) => r.type !== 'ETF');
  const breadthRows = a.rows.filter((r) => ['MAIN', 'EMERGING', 'MISSING_DATA'].includes(r.branch) || (r.branch === 'EXCLUDED' && ['COMMON', 'ADR', 'REIT'].includes(r.type) && r.reasons[0] !== 'NO_PRICE_DATA'));
  const breadth = breadthHistory(breadthRows, dates);
  const regime = marketRegime(a, breadth, cfg);
  const sectors = sectorAnalysis(a, cfg);
  const macro = await macroSummary(db, asOf);
  const status: 'COMPLETE' | 'PARTIAL' = opts.syncIssues > 0 || !a.benchSeries ? 'PARTIAL' : 'COMPLETE';
  if (!a.benchSeries) w.errors.push(`benchmark ${cfg.benchmarks.market} has no data: RS and regime unavailable`);

  // ---------- 01 overview ----------
  const byBranch = new Map<string, number>();
  for (const r of a.rows) byBranch.set(r.branch, (byBranch.get(r.branch) ?? 0) + 1);
  const exclusionCounts = new Map<string, number>();
  for (const r of a.rows) if (r.branch !== 'MAIN') for (const x of r.reasons.length ? r.reasons : r.flags) exclusionCounts.set(x, (exclusionCounts.get(x) ?? 0) + 1);
  const uniqIssuers = new Set(a.rows.filter((r) => r.branch === 'MAIN').map((r) => r.issuer_id ?? r.instrument_id)).size;
  const last = breadth[breadth.length - 1];
  const regimeFacts = Object.entries(regime.facts).map(([k, v]) => [k, typeof v === 'number' ? (Math.abs(v) < 5 && !k.includes('denominator') ? rnd(v, 4) : rnd(v, 2)) : String(v)]);
  const etfRows = a.rows.filter((r) => r.type === 'ETF');
  w.md(
    '01_market_overview.md',
    [
      `# Обзор рынка — срез ${asOf}`,
      syntheticBanner(cfg),
      DISCLAIMER,
      '',
      `## Режим рынка (описательно, не прогноз): **${regime.label}**`,
      `Уверенность в данных: ${regime.data_confidence}. Базовое правило: прокси ${a.benchSymbol} выше растущей SMA200 и breadth ≥ ${fmtPct(cfg.regime.breadth_supportive, 0)} → SUPPORTIVE; ниже SMA200 при падающей breadth → WEAK; иначе MIXED.`,
      '',
      mdTable(['факт', 'значение'], regimeFacts),
      regime.conflicts.length ? `\n**Противоречивые сигналы:** ${regime.conflicts.join('; ')}` : '',
      '',
      '## Ширина рынка (собственная вселенная)',
      last
        ? mdTable(
            ['метрика', 'числитель', 'знаменатель', 'доля'],
            [
              ['выше SMA50', last.above_sma50, last.n_sma50, fmtPct(last.n_sma50 ? last.above_sma50 / last.n_sma50 : null)],
              ['выше SMA200', last.above_sma200, last.n_sma200, fmtPct(last.n_sma200 ? last.above_sma200 / last.n_sma200 : null)],
              ['новые 252d high', last.new_highs, last.n_252, fmtPct(last.n_252 ? last.new_highs / last.n_252 : null)],
              ['новые 252d low', last.new_lows, last.n_252, fmtPct(last.n_252 ? last.new_lows / last.n_252 : null)],
              ['advances / declines', last.advances, last.declines, ''],
            ],
          )
        : 'н/д',
      '',
      'Breadth рассчитана на текущем списке инструментов (current-universe retrospective). Без исторической PIT-вселенной прошлые значения содержат survivorship bias.',
      '',
      '## Бенчмарки',
      mdTable(
        ['ETF', 'ret 21d', 'ret 63d', 'ret 252d', 'выше SMA200', 'просадка от пика'],
        etfRows.map((r) => [r.symbol, fmtPct(r.price?.ret_21), fmtPct(r.price?.ret_63), fmtPct(r.price?.ret_252), String(r.price?.above_sma200 ?? 'н/д'), fmtPct(r.price?.drawdown_from_peak)]),
      ),
      `Базис доходностей: ${a.dividendsKnown ? 'total return (дивиденды учтены, где известны)' : 'PRICE RETURN (дивиденды неизвестны)'}.`,
      '',
      '## Покрытие вселенной',
      mdTable(
        ['ветка', 'кол-во'],
        [...byBranch.entries()].sort().map(([k, v]) => [k, v]),
      ),
      `Всего инструментов: ${a.instrumentsTotal}; уникальных эмитентов в MAIN: ${uniqIssuers}.`,
      '',
      '## Причины исключений / флаги (вне MAIN)',
      mdTable(
        ['причина', 'кол-во'],
        [...exclusionCounts.entries()].sort((x, y) => y[1] - x[1]).map(([k, v]) => [k, v]),
      ),
      '',
      '## Ротация секторов (топ по 63d, equal-weight)',
      mdTable(
        ['сектор', 'n', 'EW 63d', 'отн. бенчмарка', 'rank', 'Δ4н', 'Δ12н', '>SMA200', 'лидеры'],
        [...sectors.rows].sort((x, y) => (x.rank_now ?? 99) - (y.rank_now ?? 99)).map((s) => [s.sector, s.members, fmtPct(s.ew_ret_63), fmtPct(s.rel_ret_63), s.rank_now, s.rank_change_4w, s.rank_change_12w, fmtPct(s.breadth_above_sma200), s.top_names]),
      ),
      '',
      '## Независимые срезы (не единый top-N)',
      mdTable(
        ['срез', 'прошли фильтр', 'в отчете', 'тикеры'],
        Object.entries(screen.slices).map(([, v]) => [v.label, v.eligible_count, v.members.length, v.members.slice(0, 12).join(' ') + (v.members.length > 12 ? ' …' : '')]),
      ),
      '',
      `Кандидатов для AI (union, дедупликация по эмитенту): **${screen.candidates.length}** в ${screen.batches.length} batch(ах) по ≤${cfg.screening.batch_size}. Полный индекс — \`10_all_companies.csv\`. AI не анализировал тысячи компаний индивидуально, если ему передали только batches кандидатов.`,
    ].join('\n'),
    'Market regime, breadth, coverage, sectors, slices',
  );

  // ---------- 02 macro ----------
  w.md(
    '02_macro_environment.md',
    [
      `# Макро-среда — значения, известные на ${asOf}`,
      syntheticBanner(cfg),
      'Используются только версии (vintages), опубликованные не позже даты среза. Разницы ставок — в процентных пунктах. CPI/PCE/INDPRO/GDP показаны как YoY %, рассчитанный из индекса. Квартальный GDP не сопоставлять с дневными ценами напрямую.',
      '',
      mdTable(
        ['серия', 'описание', 'дата набл.', 'vintage', 'значение', '1м назад', '3м', '12м', 'Δ12м', 'ед.', 'перц. 10л', 'n', 'примечание'],
        macro.map((m) => [m.series_id, m.label, m.last_date, m.last_vintage, rnd(m.value, 3), rnd(m.value_1m, 3), rnd(m.value_3m, 3), rnd(m.value_12m, 3), rnd(m.change_12m, 3), m.units, fmtPct(m.percentile_10y, 0), m.observations, m.note]),
      ),
    ].join('\n'),
    'Macro levels with vintages known at as_of',
  );

  // ---------- 03 sectors ----------
  w.csv('03_sector_rotation.csv', sectors.rows.map((s) => ({ ...s, breadth_above_sma50: rnd(s.breadth_above_sma50), breadth_above_sma200: rnd(s.breadth_above_sma200), ew_ret_21: rnd(s.ew_ret_21), ew_ret_63: rnd(s.ew_ret_63), ew_ret_126: rnd(s.ew_ret_126), rel_ret_63: rnd(s.rel_ret_63), median_revenue_yoy: rnd(s.median_revenue_yoy), median_operating_margin: rnd(s.median_operating_margin), median_ps: rnd(s.median_ps, 2), strong_share: rnd(s.strong_share), concentration_top3: rnd(s.concentration_top3), etf_ret_63: rnd(s.etf_ret_63) })), 'Sector rotation (equal-weight, daily rebalance), ranks now vs 4/12 weeks');
  w.csv('03b_sector_history.csv', sectors.history.map((h) => ({ date: h.date, sector: h.sector, ew_index: rnd(h.ew_index, 4) })), 'Weekly checkpoints of equal-weight sector indices (base 100)');

  // ---------- slice files ----------
  const sliceRows = (ids: string[]) =>
    screen.scored
      .filter((s) => ids.some((id) => s.slices.has(id)))
      .sort((x, y) => Math.min(...ids.map((id) => x.slice_ranks[id] ?? 1e9)) - Math.min(...ids.map((id) => y.slice_ranks[id] ?? 1e9)) || x.row.symbol.localeCompare(y.row.symbol))
      .map((s) => ({ slice: ids.filter((id) => s.slices.has(id)).join(';'), slice_rank: Math.min(...ids.map((id) => s.slice_ranks[id] ?? 1e9)), ...companyCompactRow(s.row, s, batchBy.get(s.row.instrument_id) ?? null) }) as Record<string, Cell>);
  w.csv('04_market_leaders.csv', sliceRows(['leaders']), 'Current leaders: RS 63/126/252, near highs, above SMA200');
  w.csv('05_emerging_leaders.csv', sliceRows(['emerging', 'early_trends']), 'Emerging leaders and early trends (RS acceleration, compression)');
  w.csv('06_fundamental_growth.csv', sliceRows(['fundamental_acceleration', 'turnarounds']), 'Fundamental acceleration and turnarounds');
  const vol = sliceRows(['volume_anomalies']).map((r) => {
    const row = a.rows.find((x) => x.symbol === r.symbol)!;
    return { ...r, direction: (row.price?.gap_last ?? 0) + (row.price?.ret_5 ?? 0) >= 0 ? 'UP' : 'DOWN', gap_last: rnd(row.price?.gap_last), event_context: row.filing_dates.some((d) => d >= (row.last_bar_date ?? '').slice(0, 8) + '01') ? 'FILING_THIS_MONTH' : 'UNKNOWN_CHECK_NEWS' };
  });
  w.csv('07_volume_anomalies.csv', vol, 'RVOL/robust-z anomalies, both directions; event context must be verified');
  // valuation with own-history percentiles
  const valRows = screen.scored
    .filter((s) => s.row.val?.market_cap)
    .map((s) => {
      const hist = valuationHistory(s.row, 10);
      const pct = valuationPercentiles(hist);
      return {
        symbol: s.row.symbol,
        sector: s.row.sector,
        market_cap: rnd(s.row.val?.market_cap, 0),
        market_cap_basis: s.row.val?.market_cap_basis ?? null,
        pe_ttm: rnd(s.row.val?.pe_ttm, 2),
        ps_ttm: rnd(s.row.val?.ps_ttm, 2),
        ev_sales_proxy: rnd(s.row.val?.ev_sales, 2),
        fcf_yield: rnd(s.row.val?.fcf_yield),
        ps_percentile_own_history: rnd(pct.ps_pct, 3),
        ps_samples: pct.samples_ps,
        pe_percentile_own_history: rnd(pct.pe_pct, 3),
        pe_samples: pct.samples_pe,
        ret_252: rnd(s.row.price?.ret_252),
        revenue_yoy: rnd(s.row.fund?.revenue_yoy),
        price_vs_business: isNum(s.row.price?.ret_252) && isNum(s.row.fund?.revenue_yoy) ? rnd(s.row.price!.ret_252! - s.row.fund!.revenue_yoy!) : null,
        finance_like: s.row.fund?.is_finance_like ?? null,
        note: s.row.fund?.is_finance_like ? 'EV/FCF metrics not comparable for financials' : '',
      };
    });
  w.csv('08_valuation_analysis.csv', valRows, 'Valuation vs own PIT history (descriptive, not intrinsic value)');

  // ---------- charts ----------
  if (a.benchSeries && dates.length > 50) {
    const s = a.benchSeries;
    const c = s.adj.map((b) => b.close);
    const s50 = sma(c, 50);
    const s200 = sma(c, 200);
    const tail = Math.max(0, dates.length - 756);
    const d3 = dates.slice(tail);
    w.csv('09_market_charts/benchmark.csv', seriesCsv(d3, { close_adj: c.slice(tail), sma50: s50.slice(tail), sma200: s200.slice(tail) }), 'Benchmark chart data');
    w.binary(
      '09_market_charts/benchmark.png',
      renderPng(svgChart({ title: `${a.benchSymbol}: close (split-adjusted) with SMA50/SMA200`, subtitle: `as_of ${asOf} · feed ${a.feeds.join('+')} · data: 09_market_charts/benchmark.csv`, dates: d3, lines: [{ name: 'close adj', values: c.slice(tail) }, { name: 'SMA50', values: s50.slice(tail) }, { name: 'SMA200', values: s200.slice(tail) }], yLabel: 'USD (split-adjusted)' })),
      'png',
      'Benchmark chart',
    );
    const b50 = breadth.map((p) => (p.n_sma50 ? p.above_sma50 / p.n_sma50 : null));
    const b200 = breadth.map((p) => (p.n_sma200 >= 10 ? p.above_sma200 / p.n_sma200 : null));
    w.csv('09_market_charts/breadth.csv', breadth.slice(tail).map((p) => ({ ...p, median_ret_1d: rnd(p.median_ret_1d, 6) })), 'Breadth history (numerators/denominators)');
    w.binary(
      '09_market_charts/breadth.png',
      renderPng(svgChart({ title: 'Breadth: share of universe above SMA50 / SMA200', subtitle: `current-universe retrospective · as_of ${asOf} · data: 09_market_charts/breadth.csv`, dates: d3, lines: [{ name: '% > SMA50', values: b50.slice(tail) }, { name: '% > SMA200', values: b200.slice(tail) }], yLabel: 'share of instruments', percentAxis: true, hlines: [{ y: cfg.regime.breadth_supportive, label: 'threshold' }] })),
      'png',
      'Breadth chart',
    );
    const top = [...sectors.rows].sort((x, y) => (x.rank_now ?? 99) - (y.rank_now ?? 99)).slice(0, 6);
    const secIdx = new Map<string, (number | null)[]>();
    for (const t of top) secIdx.set(t.sector, dates.map((d) => sectors.history.find((h) => h.sector === t.sector && h.date === d)?.ew_index ?? null));
    const wk = dates.map((_, k) => k).filter((k) => k >= tail && (k - 0) % 5 === 0);
    w.binary(
      '09_market_charts/sectors.png',
      renderPng(svgChart({ title: 'Equal-weight sector indices (weekly checkpoints, base 100)', subtitle: `daily rebalance; synthetic EW index, not an ETF · data: 03b_sector_history.csv`, dates: wk.map((k) => dates[k]!), lines: top.map((t) => ({ name: t.sector, values: wk.map((k) => secIdx.get(t.sector)![k] ?? null) })), yLabel: 'index level' })),
      'png',
      'Sector indices chart',
    );
  } else w.errors.push('market charts skipped: benchmark history insufficient');

  // ---------- 10 all companies / exclusions ----------
  w.csv('10_all_companies.csv', stockRows.map((r) => companyCompactRow(r, scoredBy.get(r.instrument_id), batchBy.get(r.instrument_id) ?? null)), 'EVERY instrument with branch, reasons, features, scores (searchable index)');
  w.csv(
    '10b_universe_exclusions.csv',
    a.rows.filter((r) => r.branch !== 'MAIN').map((r) => ({ symbol: r.symbol, name: r.name, type: r.type, exchange: r.exchange, branch: r.branch, primary_reason: r.reasons[0] ?? r.flags[0] ?? null, all_reasons: r.reasons.join(';'), flags: r.flags.join(';'), last_bar_date: r.last_bar_date, close_raw: rnd(r.last_close_raw), median_dollar_vol_20: rnd(r.price?.median_dollar_vol_20, 0), market_cap: rnd(r.val?.market_cap, 0), history_sessions: r.price?.history_sessions ?? 0 })),
    'Every non-MAIN instrument with reasons',
  );
  // ---------- 11/12 candidates & batches ----------
  w.csv(
    '11_candidate_index.csv',
    screen.candidates.map((c, k) => ({ order: k + 1, symbol: c.symbol, instrument_id: c.instrument_id, issuer_id: c.issuer_id, sector: c.sector, source: c.source, slices: c.slices.join(';'), slice_ranks: Object.entries(c.slice_ranks).map(([x, y]) => `${x}:${y}`).join(';'), composite: rnd(c.composite), alt_classes: c.alt_classes.join(';'), batch_id: c.batch_id, ai_priority: k < cfg.screening.ai_shortlist_max })),
    'Candidate union (deduplicated by issuer), batch membership',
  );
  screen.batches.forEach((syms, k) => {
    const id = `batch_${String(k + 1).padStart(3, '0')}`;
    w.csv(
      `12_candidate_batches/${id}.csv`,
      syms.map((sym) => {
        const r = a.rows.find((x) => x.symbol === sym)!;
        return { batch_id: id, ...companyCompactRow(r, scoredBy.get(r.instrument_id), id) };
      }),
      `Candidate batch ${id}`,
    );
  });
  // ---------- 13 themes ----------
  const themes = await db.all(`SELECT t.theme_id, t.name, t.status, l.issuer_id, l.exposure_order, l.exposure_type, l.evidence, l.evidence_date::VARCHAR AS evidence_date, l.confidence FROM themes t LEFT JOIN theme_links l USING (theme_id) WHERE coalesce(t.valid_from, DATE '1900-01-01') <= $1::DATE ORDER BY t.theme_id, l.exposure_order`, [asOf]);
  w.csv(
    '13_themes.csv',
    themes.length
      ? themes.map((t) => {
          const r = a.rows.find((x) => x.issuer_id === t.issuer_id && x.primary_class);
          return { theme_id: t.theme_id as string, theme: t.name as string, status: t.status as string, symbol: r?.symbol ?? null, exposure_order: t.exposure_order as number, exposure_type: t.exposure_type as string, evidence: t.evidence as string, evidence_date: t.evidence_date as string, confidence: t.confidence as string, rs_percentile: rnd(r?.rs_percentile), revenue_yoy: rnd(r?.fund?.revenue_yoy), ret_126: rnd(r?.price?.ret_126), quant_support: (r?.rs_percentile ?? 0) >= 0.7 ? 'YES' : 'NO' };
        })
      : [{ theme_id: 'NO_THEMES_DEFINED', theme: 'Темы добавляет владелец после AI-исследования: npm run themes:import -- --file user/themes.json', status: null, symbol: null, exposure_order: null, exposure_type: null, evidence: null, evidence_date: null, confidence: null, rs_percentile: null, revenue_yoy: null, ret_126: null, quant_support: null }],
    'Owner-defined themes with exposure evidence and quantitative support',
  );
  w.csv('14_risk_and_deterioration.csv', sliceRows(['deterioration', 'potential_overheat']), 'Deterioration and potential overheat (contrast lists, not sell signals)');
  w.csv('15_young_and_unknown.csv', screen.youngAndUnknown.map((r) => ({ ...companyCompactRow(r, scoredBy.get(r.instrument_id), batchBy.get(r.instrument_id) ?? null), comparability_note: 'short history / missing data: not comparable to MAIN ranks; no automatic entry' })), 'Young, emerging and missing-data companies (research only)');

  // ---------- 16 historical context ----------
  const benchPx = a.benchSeries ? (a.benchSeries.tr ?? a.benchSeries.adj.map((b) => b.close)) : [];
  const dd = drawdownSeries(benchPx);
  const macroAt = async (id: string) => {
    const obs = await loadMacro(db, id, asOf);
    const m = new Map(obs.map((o) => [o.date, o.value]));
    let lastV: number | null = null;
    return dates.map((d) => {
      const v = m.get(d);
      if (isNum(v)) lastV = v;
      return lastV;
    });
  };
  const ctx = historicalContext(dates, [
    { name: `${a.benchSymbol} drawdown from peak`, units: 'ratio', values: dd },
    { name: `${a.benchSymbol} 252d return`, units: 'ratio', values: benchPx.map((v, k) => (k >= 252 ? v / benchPx[k - 252]! - 1 : null)) },
    { name: 'breadth % > SMA200', units: 'ratio', values: breadth.map((p) => (p.n_sma200 >= 10 ? p.above_sma200 / p.n_sma200 : null)) },
    { name: 'breadth % > SMA50', units: 'ratio', values: breadth.map((p) => (p.n_sma50 >= 10 ? p.above_sma50 / p.n_sma50 : null)) },
    { name: 'new highs - new lows (share)', units: 'ratio', values: breadth.map((p) => (p.n_252 >= 10 ? (p.new_highs - p.new_lows) / p.n_252 : null)) },
    { name: 'VIXCLS', units: 'index', values: await macroAt('VIXCLS') },
    { name: 'BAMLH0A0HYM2 (HY OAS)', units: 'percent', values: await macroAt('BAMLH0A0HYM2') },
    { name: 'T10Y2Y', units: 'percentage points', values: await macroAt('T10Y2Y') },
  ]);
  const season = seasonality(dates, benchPx);
  w.csv(
    '16_historical_context.csv',
    [
      ...ctx.map((c) => ({ section: 'checkpoints', ...Object.fromEntries(Object.entries(c).map(([k, v]) => [k, typeof v === 'number' ? rnd(v, 5) : v])) })),
      ...season.map((s) => ({ section: `seasonality_${a.benchSymbol}_month`, metric: `month_${s.month}`, current: null, units: 'monthly return', sample_count: s.n, checkpoint_1m: null, percentile_own_history: null, history_min: rnd(s.q25, 5), history_max: rnd(s.q75, 5), history_start: s.sufficient_sample ? 'n>=5' : 'INSUFFICIENT_SAMPLE', median: rnd(s.median, 5), mean: rnd(s.mean, 5), stdev: rnd(s.stdev, 5), positive_share: rnd(s.positive_share, 3) })),
    ] as Record<string, Cell>[],
    'Current vs dated checkpoints and own-history percentiles; descriptive seasonality (q25/q75 in min/max cols)',
    ['section', 'metric', 'current', 'units', 'checkpoint_1m', 'checkpoint_3m', 'checkpoint_6m', 'checkpoint_12m', 'checkpoint_3y', 'checkpoint_5y', 'checkpoint_10y', 'percentile_own_history', 'history_min', 'history_max', 'sample_count', 'history_start', 'median', 'mean', 'stdev', 'positive_share'],
  );

  // ---------- prompts ----------
  const base = ['manifest.json', 'sources.csv', 'data_quality.md'];
  const globalFiles = [...base, '01_market_overview.md', '02_macro_environment.md', '03_sector_rotation.csv', '03b_sector_history.csv', '13_themes.csv', '16_historical_context.csv', '09_market_charts/', '11_candidate_index.csv'];
  const promptItems = [
    { id: '01_global' as const, file: '01_global.md', files: globalFiles },
    ...screen.batches.map((syms, k) => {
      const id = `batch_${String(k + 1).padStart(3, '0')}`;
      return { id: '02_batch' as const, file: `02_batch_${id}.md`, files: [...base, `12_candidate_batches/${id}.csv`, '03_sector_rotation.csv', '13_themes.csv', '(ответ на 01_global)'], tickers: syms, batchId: id };
    }),
    { id: '03_synthesis' as const, file: '03_synthesis.md', files: ['(ответ 01_global)', ...screen.batches.map((_, k) => `(ответ 02 batch_${String(k + 1).padStart(3, '0')})`), '11_candidate_index.csv', '03_sector_rotation.csv', 'data_quality.md'], tickers: screen.candidates.map((c) => c.symbol) },
    { id: '04_audit' as const, file: '04_audit.md', files: [...globalFiles, '(ответы 01–03)'] },
  ];
  writePrompts(w, promptItems, { runId: w.runId, asOf });

  // ---------- common ----------
  const coverage = {
    instruments_total: a.instrumentsTotal,
    by_branch: Object.fromEntries(byBranch),
    main_unique_issuers: uniqIssuers,
    candidates: screen.candidates.length,
    batches: screen.batches.length,
    with_fundamentals: stockRows.filter((r) => (r.fund?.quarters_available ?? 0) > 0).length,
    stocks: stockRows.length,
  };
  const missingCap = a.rows.filter((r) => r.flags.includes('MARKET_CAP_MISSING')).length;
  const stale = a.rows.filter((r) => r.reasons.some((x) => x.startsWith('STALE'))).length;
  const q25 = quantile(stockRows.map((r) => r.price?.history_sessions ?? 0), 0.25);
  await writeCommon(
    w,
    {
      cfg,
      db,
      runId: w.runId,
      asOf,
      reportType: 'market',
      feeds: a.feeds,
      priceAdjustment: `technical features on split-adjusted OHLCV; returns ${a.dividendsKnown ? 'total return where dividends known' : 'price return'}; raw prices for close_raw`,
      coverage,
      status,
      qualityLines: [
        '## Покрытие',
        mdTable(['показатель', 'значение'], Object.entries(coverage).map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : String(v)])),
        '',
        '## Пропуски и ограничения',
        `- Без рыночной капитализации (MARKET_CAP_MISSING): ${missingCap} — отдельная ветка, не молчаливый отказ.`,
        `- Устаревшие котировки (STALE): ${stale}.`,
        `- 25-й перцентиль длины истории: ${q25 ?? 'н/д'} сессий.`,
        `- Ошибки/проблемы провайдеров в последней синхронизации: ${opts.syncIssues} (см. \`data/\`-лог sync / \`npm run doctor\`).`,
        '- Вселенная — текущий список листингов: исторический анализ = current-universe retrospective (survivorship bias), не backtest без смещения.',
        '- Фундаментальные данные: PIT по дате подачи (следующая сессия). Q4 и YTD-кварталы выводятся вычитанием; EPS Q4 вычитанием — приближение.',
        '- Секторы: SIC-производная классификация (не GICS) либо fixture-метки.',
        '- null = неизвестно (причины в колонке null_reasons). Нули не подставляются.',
        ...w.errors.map((e) => `- ОШИБКА: ${e}`),
      ],
      readmeLines: [
        '## Порядок работы',
        '1. `01_market_overview.md`, `02_macro_environment.md`, `03_sector_rotation.csv`, `16_historical_context.csv` → AI запрос `prompts/01_global.md`.',
        `2. Для каждого batch (\`12_candidate_batches/\`, всего ${screen.batches.length}) → \`prompts/02_batch_<id>.md\`.`,
        '3. Синтез → `prompts/03_synthesis.md`; независимый аудит другой моделью → `prompts/04_audit.md`.',
        '4. Утвердите watchlist сами: `npm run watchlist:add -- TICKER ...`, затем `npm run research -- TICKER ...`.',
        '',
        '## Файлы',
        mdTable(['file', 'описание'], w.files.map((f) => [f.path, f.description])),
      ],
    },
    [
      { title: '1. Глобальный контекст (для 01_global)', files: [...globalFiles.filter((f) => !f.startsWith('(')), 'prompts/01_global.md'] },
      ...screen.batches.map((_, k) => ({ title: `2.${k + 1} batch_${String(k + 1).padStart(3, '0')} (для 02_batch)`, files: [`12_candidate_batches/batch_${String(k + 1).padStart(3, '0')}.csv`, `prompts/02_batch_batch_${String(k + 1).padStart(3, '0')}.md`] })),
      { title: '3. Поиск пропущенных тикеров (опционально)', files: ['10_all_companies.csv', '10b_universe_exclusions.csv', '15_young_and_unknown.csv'], note: 'Полный индекс для поиска; загрузка не означает, что AI проанализировал каждую компанию.' },
      { title: '4. Контрастные списки', files: ['04_market_leaders.csv', '05_emerging_leaders.csv', '06_fundamental_growth.csv', '07_volume_anomalies.csv', '08_valuation_analysis.csv', '14_risk_and_deterioration.csv'] },
    ],
  );
  const dir = w.finalize(
    {
      created_at: new Date().toISOString(),
      as_of: asOf,
      timezone: 'America/New_York (session dates); timestamps UTC',
      profile: opts.profile,
      mode: cfg.mode,
      feeds: a.feeds,
      price_adjustment: a.dividendsKnown ? 'split-adjusted; total return where dividends known' : 'split-adjusted; price return',
      regime: regime.label,
      coverage,
      upload_batches: screen.batches.map((syms, k) => ({ batch_id: `batch_${String(k + 1).padStart(3, '0')}`, tickers: syms })),
      stale_count: stale,
      missing_market_cap: missingCap,
    },
    status,
  );
  return { dir, status, screen, regime };
}
