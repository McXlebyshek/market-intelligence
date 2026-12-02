import { addDays, latestCompletedSession, previousSession } from '../core/calendar.js';
import type { Config } from '../core/config.js';
import type { CorporateAction } from '../core/types.js';
import { FIXTURE_END, FIXTURE_NOW } from '../fixtures/generator.js';
import { validateBars } from '../normalization/prices.js';
import { MACRO_SERIES, type ProviderIssue } from '../providers/types.js';
import type { Db } from '../storage/db.js';
import { ingestActions, ingestBars, ingestFundamentals, ingestMacro, loadInstruments, upsertUniverse } from '../storage/repository.js';
import type { Logger } from '../quality/io.js';
import type { Providers } from './providers.js';

export interface SyncReport {
  started_at: string;
  finished_at: string;
  latest_session: string;
  universe: { instruments: number; issuers: number };
  bars: { instruments_requested: number; instruments_with_data: number; inserted: number; revised: number; unchanged: number; rejected: number };
  actions: number;
  fundamentals: { issuers_requested: number; issuers_ok: number; facts: number; periods: number };
  macro: { series: number; observations: number };
  issues: ProviderIssue[];
  status: 'COMPLETE' | 'PARTIAL' | 'FAILED';
}

const FETCH_TYPES = new Set(['COMMON', 'ADR', 'REIT', 'ETF', 'OTHER']);

/** "Now" for the run: fixture mode uses a synthetic clock so results are reproducible. */
export function runNow(cfg: Config): string {
  return cfg.mode === 'offline' ? FIXTURE_NOW : new Date().toISOString();
}

export function latestSessionFor(cfg: Config): string {
  return cfg.mode === 'offline' ? FIXTURE_END : latestCompletedSession(new Date().toISOString(), cfg.availability.eod_delay_minutes);
}

export async function syncData(
  db: Db,
  cfg: Config,
  prov: Providers,
  log: Logger,
  opts: { scope: 'market' | 'symbols'; symbols?: string[]; historyYears: number; skipFundamentals?: boolean; skipMacro?: boolean; dryRun?: boolean },
): Promise<SyncReport> {
  const started = new Date().toISOString();
  const now = runNow(cfg);
  const latest = latestSessionFor(cfg);
  const issues: ProviderIssue[] = [];
  const report: SyncReport = {
    started_at: started,
    finished_at: '',
    latest_session: latest,
    universe: { instruments: 0, issuers: 0 },
    bars: { instruments_requested: 0, instruments_with_data: 0, inserted: 0, revised: 0, unchanged: 0, rejected: 0 },
    actions: 0,
    fundamentals: { issuers_requested: 0, issuers_ok: 0, facts: 0, periods: 0 },
    macro: { series: 0, observations: 0 },
    issues,
    status: 'COMPLETE',
  };
  log.info('universe: listing', { provider: prov.universe.id });
  const uni = await prov.universe.listUniverse();
  issues.push(...uni.issues);
  if (!opts.dryRun) {
    // Keep first-seen inception/inactive info of known instruments; listing snapshots do not carry history.
    const prev = new Map((await loadInstruments(db)).map((i) => [i.instrument_id, i]));
    for (const r of uni.records) {
      const p = prev.get(r.instrument.instrument_id);
      if (p && !r.instrument.inception) r.instrument.inception = p.inception;
    }
    report.universe = await upsertUniverse(db, uni.records);
    if (prov.universe.id !== 'fixture' && uni.records.length > 1000) {
      // Instruments that disappeared from the current listing are marked inactive (possible delisting) — never deleted.
      const ids = new Set(uni.records.map((r) => r.instrument.instrument_id));
      for (const p of prev.values())
        if (!ids.has(p.instrument_id) && !p.inactive_date) await db.run(`UPDATE instruments SET inactive_date = $2::DATE WHERE instrument_id = $1`, [p.instrument_id, latest]);
    }
  }
  else report.universe = { instruments: uni.records.length, issuers: new Set(uni.records.map((r) => r.issuer?.issuer_id).filter(Boolean)).size };

  const instruments = await loadInstruments(db);
  let targets = instruments.filter((i) => FETCH_TYPES.has(i.type) && !(i.inactive_date && i.inactive_date < addDays(latest, -3650)));
  if (opts.scope === 'symbols') {
    const want = new Set((opts.symbols ?? []).map((s) => s.toUpperCase()));
    targets = instruments.filter((i) => want.has(i.symbol));
    for (const s of want) if (!targets.some((t) => t.symbol === s)) issues.push({ provider: 'universe', scope: s, code: 'NOT_FOUND', message: 'symbol not in universe' });
  }
  // Benchmarks are always included
  const benchSyms = new Set([cfg.benchmarks.market, cfg.benchmarks.nasdaq, cfg.benchmarks.small_cap, cfg.benchmarks.equal_weight, ...Object.values(cfg.benchmarks.sector_etfs)].filter(Boolean) as string[]);
  for (const i of instruments) if (benchSyms.has(i.symbol) && !targets.includes(i)) targets.push(i);
  report.bars.instruments_requested = targets.length;

  const defaultFrom = addDays(latest, -Math.round(opts.historyYears * 365.25));
  // Group by watermark so incremental requests are batched
  const watermarks = new Map<string, string>();
  for (const r of await db.all(`SELECT instrument_id, max(session_date)::VARCHAR AS d FROM bars WHERE interval='1d' GROUP BY instrument_id`)) watermarks.set(r.instrument_id as string, r.d as string);
  const groups = new Map<string, typeof targets>();
  for (const t of targets) {
    const wm = watermarks.get(t.instrument_id);
    // overlap of 5 sessions catches late corrections
    let from = wm ? wm : defaultFrom;
    if (wm) for (let k = 0; k < 5; k++) from = previousSession(from);
    if (from < defaultFrom && !wm) from = defaultFrom;
    groups.set(from, [...(groups.get(from) ?? []), t]);
  }
  for (const [from, group] of groups) {
    const symbols = group.map((g) => g.symbol);
    log.info('bars: fetching', { from, to: latest, symbols: symbols.length });
    const res = await prov.market.getDailyBars(symbols, from, latest);
    issues.push(...res.issues);
    for (const g of group) {
      const raw = res.bars.get(g.symbol) ?? [];
      const { valid, rejected } = validateBars(raw);
      report.bars.rejected += rejected.length;
      for (const r of rejected) issues.push({ provider: prov.market.id, scope: g.symbol, code: 'INVALID_PAYLOAD', message: `bar ${r.date}: ${r.reason}` });
      if (valid.length) report.bars.instruments_with_data++;
      if (opts.dryRun) continue;
      const ins = await ingestBars(db, g.instrument_id, valid, { provider: prov.market.id, feed: prov.market.feed, fetchedAt: now, delayMinutes: cfg.availability.eod_delay_minutes });
      report.bars.inserted += ins.inserted;
      report.bars.revised += ins.revised;
      report.bars.unchanged += ins.unchanged;
    }
    await db.setState(`bars:${from}`, latest);
  }

  // Corporate actions over the whole history window for fetched symbols
  const ca = await prov.market.getCorporateActions(targets.map((t) => t.symbol), defaultFrom, latest);
  issues.push(...ca.issues);
  const bySym = new Map(instruments.map((i) => [i.symbol, i.instrument_id]));
  const actions: CorporateAction[] = [];
  for (const a of ca.actions) {
    const id = bySym.get(a.symbol) ?? (a.new_symbol ? bySym.get(a.new_symbol) : undefined);
    if (!id) continue;
    const { symbol: _s, new_symbol: _n, ...rest } = a;
    actions.push({ ...rest, instrument_id: id });
    if (a.type === 'SYMBOL_CHANGE' && a.new_symbol && !opts.dryRun) {
      await db.run(`INSERT OR IGNORE INTO symbol_history VALUES ($1, $2, $3::DATE, NULL, now())`, [id, a.new_symbol, a.effective_date]);
      await db.run(`UPDATE symbol_history SET valid_to = ($2::DATE - INTERVAL 1 DAY) WHERE instrument_id = $1 AND symbol = $3 AND valid_to IS NULL`, [id, a.effective_date, a.symbol]);
    }
  }
  if (!opts.dryRun) report.actions = await ingestActions(db, actions);
  await db.setState('dividends_known', prov.market.id === 'fixture' || prov.market.id === 'alpaca' ? 'true' : 'false');

  // Fundamentals
  if (prov.fundamentals && !opts.skipFundamentals) {
    const issuers = new Map<string, (typeof targets)[number]>();
    for (const t of targets) if (t.issuer_id && t.cik && t.type !== 'ETF') issuers.set(t.issuer_id, t);
    report.fundamentals.issuers_requested = issuers.size;
    let k = 0;
    for (const [issuerId, t] of issuers) {
      const stateKey = `facts:${t.cik}`;
      const last = await db.getState(stateKey);
      if (cfg.mode === 'live' && last && last >= addDays(now.slice(0, 10), -7)) {
        report.fundamentals.issuers_ok++;
        continue; // checkpoint: refreshed within a week
      }
      try {
        const res = await prov.fundamentals.getCompanyFacts(t.cik!);
        if (!res) {
          issues.push({ provider: prov.fundamentals.id, scope: t.cik!, code: 'NOT_FOUND', message: `no companyfacts for ${t.symbol}` });
          continue;
        }
        if (!opts.dryRun) {
          const r = await ingestFundamentals(
            db,
            { issuer_id: issuerId, cik: t.cik, legal_name: t.legal_name ?? t.name, sic: t.sic, fiscal_year_end: t.fiscal_year_end, country: null, is_foreign_filer: !!t.is_foreign_filer },
            res.facts,
            res.filings,
          );
          report.fundamentals.facts += r.facts;
          report.fundamentals.periods += r.periods;
          await db.setState(stateKey, now.slice(0, 10));
        }
        report.fundamentals.issuers_ok++;
      } catch (e) {
        issues.push({ provider: prov.fundamentals.id, scope: t.cik!, code: 'NETWORK', message: (e as Error).message });
      }
      if (++k % 100 === 0) log.info('fundamentals progress', { done: k, total: issuers.size });
    }
  } else if (!prov.fundamentals) issues.push({ provider: 'fundamentals', scope: '*', code: 'BLOCKED', message: 'no fundamentals provider configured' });

  if (prov.macro && !opts.skipMacro) {
    for (const s of MACRO_SERIES) {
      try {
        const obs = await prov.macro.getSeries(s.id, addDays(defaultFrom, -400));
        if (!opts.dryRun) report.macro.observations += await ingestMacro(db, obs);
        report.macro.series++;
      } catch (e) {
        issues.push({ provider: prov.macro.id, scope: s.id, code: 'NETWORK', message: (e as Error).message });
      }
    }
  } else if (!prov.macro) issues.push({ provider: 'macro', scope: '*', code: 'BLOCKED', message: 'no macro provider configured' });

  await db.setState('last_sync', now);
  await db.checkpoint();
  report.finished_at = new Date().toISOString();
  const hard = issues.filter((i) => i.code !== 'NOT_FOUND');
  report.status = report.bars.instruments_with_data === 0 ? 'FAILED' : hard.length ? 'PARTIAL' : 'COMPLETE';
  return report;
}
