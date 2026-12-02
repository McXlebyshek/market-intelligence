/** Load PIT data for an as-of date and compute per-instrument features, fundamentals, valuation, eligibility. */
import { addDays } from '../core/calendar.js';
import type { Config } from '../core/config.js';
import { isNum, percentileRanks } from '../core/math.js';
import type { FinancialPeriod } from '../core/types.js';
import { annualTable, fundamentalFeatures, valuation, type FundamentalFeatures, type Valuation } from '../analytics/fundamentals.js';
import { priceFeatures, type PriceFeatures } from '../analytics/indicators.js';
import { pitSelect } from '../normalization/financials.js';
import { adjustSeries, type AdjustedSeries } from '../normalization/prices.js';
import type { Db } from '../storage/db.js';
import { cutoffUtc, loadActions, loadAllBars, loadFilingDates, loadInstruments, loadPeriods, type InstrumentRow } from '../storage/repository.js';
import { eligibility, type Branch } from '../universe/eligibility.js';

export interface CompanyRow {
  instrument_id: string;
  symbol: string;
  name: string;
  issuer_id: string | null;
  cik: string | null;
  exchange: string;
  type: string;
  share_class: string | null;
  sector: string;
  sector_source: string;
  sic: string | null;
  branch: Branch;
  reasons: string[];
  flags: string[];
  last_bar_date: string | null;
  last_close_raw: number | null;
  return_basis: 'TOTAL_RETURN' | 'PRICE_RETURN';
  price: PriceFeatures | null;
  fund: FundamentalFeatures | null;
  val: Valuation | null;
  pit: FinancialPeriod[];
  annual_eps: { period_end: string; eps: number }[];
  filing_dates: string[];
  series: AdjustedSeries | null;
  rs_percentile: number | null;
  issuer_classes: string[];
  primary_class: boolean;
}

export interface Analysis {
  asOf: string;
  cutoff: string;
  rows: CompanyRow[];
  bench: Map<string, number>; // benchmark adjusted (TR if available) by date
  benchSeries: AdjustedSeries | null;
  benchSymbol: string;
  dividendsKnown: boolean;
  feeds: string[];
  instrumentsTotal: number;
}

export function benchmarkSymbols(cfg: Config): Set<string> {
  return new Set([cfg.benchmarks.market, cfg.benchmarks.nasdaq, cfg.benchmarks.small_cap, cfg.benchmarks.equal_weight, ...Object.values(cfg.benchmarks.sector_etfs)].filter(Boolean) as string[]);
}

export async function buildAnalysis(db: Db, cfg: Config, asOf: string, opts: { onlyIds?: Set<string>; historyYears?: number } = {}): Promise<Analysis> {
  const cutoff = cutoffUtc(asOf, cfg.availability.eod_delay_minutes);
  const instruments = await loadInstruments(db);
  const fromDate = addDays(asOf, -Math.round((opts.historyYears ?? 12) * 366));
  const allBars = await loadAllBars(db, asOf, cutoff, fromDate);
  const actions = await loadActions(db, cutoff);
  const periods = await loadPeriods(db, asOf);
  const filings = await loadFilingDates(db, asOf);
  const dividendsKnown = (await db.getState('dividends_known')) === 'true';
  const feeds = (await db.all('SELECT DISTINCT feed FROM bars')).map((r) => r.feed as string);
  const benchSyms = benchmarkSymbols(cfg);
  const benchInst = instruments.find((i) => i.symbol === cfg.benchmarks.market);
  let benchSeries: AdjustedSeries | null = null;
  const bench = new Map<string, number>();
  if (benchInst) {
    benchSeries = adjustSeries(allBars.get(benchInst.instrument_id) ?? [], actions.get(benchInst.instrument_id) ?? [], asOf, cutoff, dividendsKnown);
    const s = benchSeries.tr ?? benchSeries.adj.map((b) => b.close);
    benchSeries.dates.forEach((d, k) => bench.set(d, s[k]!));
  }
  // Issuer -> classes (to avoid double-counting market cap)
  const classes = new Map<string, InstrumentRow[]>();
  for (const i of instruments) if (i.issuer_id && ['COMMON', 'ADR', 'REIT'].includes(i.type)) classes.set(i.issuer_id, [...(classes.get(i.issuer_id) ?? []), i]);

  const rows: CompanyRow[] = [];
  for (const inst of instruments) {
    if (opts.onlyIds && !opts.onlyIds.has(inst.instrument_id) && !benchSyms.has(inst.symbol)) continue;
    const bars = allBars.get(inst.instrument_id) ?? [];
    const series = bars.length ? adjustSeries(bars, actions.get(inst.instrument_id) ?? [], asOf, cutoff, dividendsKnown) : null;
    const pf = series && series.adj.length ? priceFeatures(series.adj, series.tr ?? series.adj.map((b) => b.close), bench.size ? bench : null) : null;
    const pitAll = inst.issuer_id ? (periods.get(inst.issuer_id) ?? []) : [];
    const pit = pitSelect(pitAll, asOf);
    const fund = inst.issuer_id && inst.type !== 'ETF' ? fundamentalFeatures(pit, inst.sic) : null;
    const lastRaw = series?.raw[series.raw.length - 1]?.close ?? null;
    const sharesStaleDays = fund?.shares_as_of ? (new Date(asOf).getTime() - new Date(fund.shares_as_of).getTime()) / 86400000 : null;
    const val = fund ? valuation(lastRaw, fund, null, sharesStaleDays) : null;
    const flags: string[] = [];
    const cls = inst.issuer_id ? (classes.get(inst.issuer_id) ?? []) : [];
    if (cls.length > 1) flags.push('MULTI_CLASS_ISSUER');
    if (val && cls.length > 1) val.market_cap_basis += ' MULTI_CLASS: issuer total shares x this class price (approximation; counted once per issuer)';
    if (fund?.is_finance_like) flags.push('FINANCIAL_SECTOR_METRICS_DIFFER');
    if (series?.splitsApplied.length) flags.push(`SPLIT_ADJUSTED_${series.splitsApplied.map((s) => `${s.date}x${s.factor}`).join('_')}`);
    if (sharesStaleDays !== null && sharesStaleDays > 120) flags.push('SHARES_OUTSTANDING_STALE');
    if (fund && fund.quarters_available === 0) flags.push('NO_FUNDAMENTALS');
    if (!inst.cik && inst.type !== 'ETF') flags.push('NO_CIK_MAPPING');
    const el = eligibility(
      {
        type: inst.type,
        exchange: inst.exchange,
        inactive_date: inst.inactive_date,
        last_bar_date: series?.dates[series.dates.length - 1] ?? null,
        history_sessions: series?.adj.length ?? 0,
        last_close_raw: lastRaw,
        median_dollar_vol_20: pf?.median_dollar_vol_20 ?? null,
        market_cap: val?.market_cap ?? null,
        is_benchmark: benchSyms.has(inst.symbol),
      },
      asOf,
      cfg.universe,
    );
    const annual = annualTable(pit)
      .filter((a) => isNum(a.values.eps_diluted))
      .map((a) => ({ period_end: a.period_end, eps: a.values.eps_diluted! }));
    rows.push({
      instrument_id: inst.instrument_id,
      symbol: inst.symbol,
      name: inst.name,
      issuer_id: inst.issuer_id,
      cik: inst.cik,
      exchange: inst.exchange,
      type: inst.type,
      share_class: inst.share_class,
      sector: inst.sector ?? (inst.type === 'ETF' ? 'ETF' : 'Unknown'),
      sector_source: inst.sector_source ?? 'unknown',
      sic: inst.sic,
      branch: el.branch,
      reasons: el.reasons,
      flags: [...el.flags, ...flags],
      last_bar_date: series?.dates[series.dates.length - 1] ?? null,
      last_close_raw: lastRaw,
      return_basis: series?.returnBasis ?? 'PRICE_RETURN',
      price: pf,
      fund,
      val,
      pit,
      annual_eps: annual,
      filing_dates: inst.cik ? (filings.get(inst.cik) ?? []) : [],
      series,
      rs_percentile: null,
      issuer_classes: cls.map((c) => c.symbol),
      primary_class: true,
    });
  }
  // Primary class per issuer = most liquid class
  const byIssuer = new Map<string, CompanyRow[]>();
  for (const r of rows) if (r.issuer_id && r.issuer_classes.length > 1) byIssuer.set(r.issuer_id, [...(byIssuer.get(r.issuer_id) ?? []), r]);
  for (const list of byIssuer.values()) {
    list.sort((a, b) => (b.price?.median_dollar_vol_20 ?? 0) - (a.price?.median_dollar_vol_20 ?? 0) || a.symbol.localeCompare(b.symbol));
    list.forEach((r, k) => {
      r.primary_class = k === 0;
      if (k > 0) r.flags.push(`SECONDARY_CLASS_OF_${list[0]!.symbol}`);
    });
  }
  // Cross-sectional RS percentile among MAIN+EMERGING (average of 63/126/252 RS ranks)
  const pool = rows.filter((r) => r.branch === 'MAIN' || r.branch === 'EMERGING');
  const ranks = ['rs_63', 'rs_126', 'rs_252'].map((k) => percentileRanks(pool.map((r) => (r.price as unknown as Record<string, number | null> | null)?.[k] ?? null)));
  pool.forEach((r, k) => {
    const v = ranks.map((x) => x[k]).filter(isNum);
    r.rs_percentile = v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  });
  return { asOf, cutoff, rows, bench, benchSeries, benchSymbol: cfg.benchmarks.market, dividendsKnown, feeds, instrumentsTotal: instruments.length };
}
