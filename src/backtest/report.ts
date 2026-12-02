import type { Config } from '../core/config.js';
import type { Cell } from '../quality/io.js';
import { renderPng, svgChart } from '../reporting/charts.js';
import { syntheticBanner, writeCommon } from '../reporting/common.js';
import { mdTable, rnd, type ReportWriter } from '../reporting/writer.js';
import type { Analysis } from '../screening/pipeline.js';
import type { Db } from '../storage/db.js';
import { buyAndHold, metrics, momentumBaseline, prepare, runBacktest, type BtParams, type Metrics } from './engine.js';

function mrow(name: string, m: Metrics): Record<string, Cell> {
  return { variant: name, ...Object.fromEntries(Object.entries(m).map(([k, v]) => [k, typeof v === 'number' ? rnd(v, 5) : v])) };
}

export async function writeBacktestReport(w: ReportWriter, db: Db, cfg: Config, a: Analysis, from: string, to: string, profile: string): Promise<string> {
  const universe = a.rows.filter((r) => ['COMMON', 'ADR', 'REIT'].includes(r.type) && r.series && r.primary_class);
  const series = prepare(universe, cfg);
  const calendar = a.benchSeries?.dates ?? [];
  const base: BtParams = {
    from,
    to,
    initialCash: cfg.backtest.initial_cash,
    maxPositions: cfg.backtest.max_positions,
    riskPerTrade: cfg.backtest.risk_per_trade_pct,
    slippageBps: cfg.backtest.slippage_bps,
    fees: { per_share: cfg.backtest.fee_per_share, min_per_order: cfg.backtest.fee_min, max_pct_of_trade: 0.01 },
    executionDelay: 0,
    maxExtensionAtr: cfg.strategies.darvas.max_extension_atr,
    delistingHaircut: 0.3,
    minPrice: cfg.universe.min_price,
    requireVolume: false,
  };
  const main = runBacktest(series, calendar, base);
  const variants: [string, BtParams][] = [
    ['darvas_price_only', base],
    ['darvas_volume_confirmed', { ...base, requireVolume: true }],
    ['stress_slippage_x3', { ...base, slippageBps: base.slippageBps * 3 }],
    ['stress_fees_x3', { ...base, fees: { ...base.fees, per_share: base.fees.per_share * 3, min_per_order: base.fees.min_per_order * 3 } }],
    ['stress_execution_delay_1', { ...base, executionDelay: 1 }],
  ];
  const results = variants.map(([n, p]) => {
    const r = n === 'darvas_price_only' ? main : runBacktest(series, calendar, p);
    return { n, r, m: metrics(r.equity, r.dates, r.trades, r.exposure, r.costs) };
  });
  const benchRow = a.rows.find((r) => r.symbol === a.benchSymbol);
  const bh = benchRow?.series ? buyAndHold(benchRow, main.dates, base.initialCash) : [];
  const mom = momentumBaseline(universe, main.dates, base.initialCash, base.slippageBps);
  const cash = main.dates.map(() => base.initialCash);
  const metricRows = [
    ...results.map((x) => mrow(x.n, x.m)),
    mrow(`buy_and_hold_${a.benchSymbol}_${a.dividendsKnown ? 'TR' : 'PR'}`, metrics(bh, main.dates, [], bh.map(() => 1), 0)),
    mrow('momentum_12_1_top_decile_ew_monthly', metrics(mom, main.dates, [], mom.map(() => 1), 0)),
    mrow('cash_0pct', metrics(cash, main.dates, [], cash.map(() => 0), 0)),
  ];
  w.csv('metrics.csv', metricRows, 'Metrics per variant and baselines (Sharpe/Sortino with rf=0)');
  // chronological segments (no optimisation was performed; parameters fixed from config)
  const n = main.dates.length;
  const cuts = [0, Math.floor(n * 0.6), Math.floor(n * 0.8), n];
  const seg = ['train_60pct', 'validation_20pct', 'locked_oos_20pct'].map((name, k) => {
    const eq = main.equity.slice(cuts[k], cuts[k + 1]);
    const ds = main.dates.slice(cuts[k], cuts[k + 1]);
    const tr = main.trades.filter((t) => t.entry_date >= (ds[0] ?? '') && t.entry_date <= (ds[ds.length - 1] ?? ''));
    return { segment: name, from: ds[0] ?? null, to: ds[ds.length - 1] ?? null, ...mrow(name, metrics(eq, ds, tr, main.exposure.slice(cuts[k], cuts[k + 1]), 0)) };
  });
  w.csv('segments.csv', seg as Record<string, Cell>[], 'Chronological train/validation/OOS segments (fixed params, no tuning)');
  w.csv('trades.csv', main.trades.map((t) => ({ ...t, entry_price: rnd(t.entry_price), exit_price: rnd(t.exit_price), initial_stop: rnd(t.initial_stop), qty: rnd(t.qty, 4), fees: rnd(t.fees, 2), dividends: rnd(t.dividends, 2), pnl: rnd(t.pnl, 2), r_multiple: rnd(t.r_multiple, 3) })), 'All trades of the base variant (exact fill assumptions)');
  w.csv('skipped_signals.csv', main.skipped, 'Signals not executed and why');
  w.csv('equity_curve.csv', main.dates.map((d, k) => ({ date: d, darvas: rnd(main.equity[k]!, 2), buy_and_hold: rnd(bh[k] ?? null, 2), momentum_baseline: rnd(mom[k] ?? null, 2), exposure: rnd(main.exposure[k]!, 4) })), 'Equity curves');
  w.binary(
    'charts/equity.png',
    renderPng(svgChart({ title: 'Equity: Darvas replay vs baselines', subtitle: `${from}..${to} · next-open execution, fees+slippage, no leverage · data: equity_curve.csv`, dates: main.dates, lines: [{ name: 'Darvas', values: main.equity }, { name: `B&H ${a.benchSymbol}`, values: bh }, { name: 'Momentum EW', values: mom }, { name: 'Cash', values: cash, dashed: true }], yLabel: 'USD' })),
    'png',
    'Equity chart',
  );
  const m0 = results[0]!.m;
  w.md(
    'backtest_summary.md',
    [
      `# Backtest Darvas — ${from}..${to}`,
      syntheticBanner(cfg),
      '> **Ограниченный retrospective.** Вселенная — инструменты, имеющиеся в локальной БД (без PIT-членства и, вероятно, без делистингов) → survivorship bias. Результат не является несмещенной оценкой и не доказывает прибыльность.',
      '',
      mdTable(['вариант', 'total', 'CAGR', 'maxDD', 'Sharpe(rf=0)', 'сделок', 'win', 'E[R]', 'PF'], metricRows.map((m) => [m.variant as string, m.total_return as number, m.cagr as number, m.max_drawdown as number, m.sharpe_rf0 as number, m.trades as number, m.win_rate as number, m.expectancy_r as number, (m.profit_factor as number) ?? 'undefined'])),
      '',
      '## Допущения исполнения',
      '- Сигнал на закрытии → вход на открытии следующей сессии (+slippage). Гэп выше trigger + max_extension×ATR → пропуск.',
      '- Стоп: гэп ниже стопа → выход по открытию; касание стопа → по стопу (−slippage). В день входа касание стопа считается исполнением (порядок high/low неизвестен).',
      '- Комиссии с обеих сторон (per-share + минимум), без плеча, только long. Трейлинг: стоп поднимается к новой подтвержденной коробке.',
      `- Делистинг без данных о выплате: стресс-допущение −${base.delistingHaircut * 100}% к последнему закрытию.`,
      '- Параметры не оптимизировались; сегменты train/validation/OOS — хронологические.',
      `- Ожидание в R базового варианта: ${rnd(m0.expectancy_r, 3) ?? 'н/д'}; реальный результат может быть хуже.`,
    ].join('\n'),
    'Backtest summary with limitations',
  );
  await writeCommon(
    w,
    { cfg, db, runId: w.runId, asOf: a.asOf, reportType: 'backtest', feeds: a.feeds, priceAdjustment: 'signals on split-adjusted series; executions on raw prices; splits adjust qty/stop', coverage: { instruments: series.length, trades: main.trades.length }, status: 'PARTIAL', qualityLines: ['- Статус PARTIAL всегда: нет PIT-вселенной/делистингов → retrospective with survivorship bias.', '- Фундаментальные фильтры в варианте B и AI-оверлей D не реализованы в этой версии (см. docs/known-limitations.md).'], readmeLines: ['См. `backtest_summary.md`.'] },
    [{ title: 'Результаты', files: ['backtest_summary.md', 'metrics.csv', 'segments.csv', 'trades.csv'] }],
  );
  return w.finalize({ created_at: new Date().toISOString(), as_of: a.asOf, profile, mode: cfg.mode, from, to, strategy: 'darvas-1.0' }, 'PARTIAL');
}
