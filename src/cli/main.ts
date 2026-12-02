#!/usr/bin/env node
/**
 * Market Intelligence CLI. Analytical and manual only: no orders are ever sent, no paid AI APIs are called.
 * Exit codes: 0 ok (COMPLETE/PARTIAL), 1 unexpected failure / FAILED run, 2 user/config error.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Command, Option } from 'commander';
import { isTradingDay, sessionOnOrBefore } from '../core/calendar.js';
import { loadConfig, PROJECT_ROOT, type Config } from '../core/config.js';
import { Logger, readJsonFile, redact, safeJson, safeResolve, UserError } from '../quality/io.js';
import { backupDbFile, Db } from '../storage/db.js';
import { loadInstruments, resolveSymbol, saveQuotes } from '../storage/repository.js';
import { makeProviders, loadEnv, type Providers } from './providers.js';
import { latestSessionFor, runNow, syncData } from './sync.js';
import { buildAnalysis } from '../screening/pipeline.js';
import { newRunId, ReportWriter } from '../reporting/writer.js';
import { writeMarketReport } from '../reporting/market-report.js';
import { writeResearchReport } from '../research/dossier.js';
import { writeEntriesReport } from '../research/entries.js';
import { writePortfolioReport } from '../portfolio/review.js';
import { writeBacktestReport } from '../backtest/report.js';
import { breadthHistory, marketRegime } from '../analytics/market.js';
import { CloseSchema, FillSchema, parseOrThrow, PlanSchema, recordClose, recordFill, recordReversal, recordStop, replayPositions, ReversalSchema, ReviewImportSchema, StopSchema } from '../portfolio/ledger.js';
import { sizePosition } from '../portfolio/risk.js';
import { ALLOWED_HOSTS, FORBIDDEN_HOSTS } from '../providers/http.js';
import type { Quote } from '../core/types.js';
import { writeTemplates } from './templates.js';
import { z } from 'zod';

interface GlobalOpts {
  profile: string;
  json?: boolean;
  offline?: boolean;
  asOf?: string;
  out?: string;
  runId?: string;
  dryRun?: boolean;
  quiet?: boolean;
}

const program = new Command();
program
  .name('mi')
  .description('Market Intelligence & Investment Research System (local, analytical, manual; never trades)')
  .addOption(new Option('--profile <name>', 'config profile: offline (synthetic demo) | live').default(process.env.MI_PROFILE ?? 'offline'))
  .option('--json', 'print machine-readable JSON result')
  .option('--offline', 'live profile: use local cache only, no network')
  .option('--as-of <date>', 'analysis date YYYY-MM-DD or "latest"')
  .option('--out <dir>', 'reports directory override')
  .option('--run-id <id>', 'explicit run id (must be unique)')
  .option('--dry-run', 'do not write to the database')
  .option('--quiet', 'less logging')
  .showHelpAfterError();

function ctx(): { g: GlobalOpts; cfg: Config; log: Logger } {
  const g = program.opts<GlobalOpts>();
  loadEnv(PROJECT_ROOT);
  // Env overrides let tests and multiple workspaces use isolated directories.
  const ov: Record<string, string> = {};
  if (process.env.MI_DATA_DIR) ov.data_dir = path.resolve(process.env.MI_DATA_DIR);
  if (process.env.MI_USER_DIR) ov.user_dir = path.resolve(process.env.MI_USER_DIR);
  if (process.env.MI_REPORTS_DIR) ov.reports_dir = path.resolve(process.env.MI_REPORTS_DIR);
  if (g.out) ov.reports_dir = path.resolve(g.out);
  const cfg = loadConfig({ profile: g.profile, overrides: ov });
  return { g, cfg, log: new Logger(undefined, !!g.quiet || !!g.json) };
}

function dbFile(cfg: Config): string {
  return path.join(cfg.data_dir, 'market.duckdb');
}

async function openDb(cfg: Config): Promise<Db> {
  const db = await Db.open(dbFile(cfg));
  await db.migrate();
  return db;
}

function resolveAsOf(cfg: Config, asOf?: string): string {
  const latest = latestSessionFor(cfg);
  if (!asOf || asOf === 'latest') return latest;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new UserError(`--as-of must be YYYY-MM-DD or latest, got ${asOf}`);
  if (asOf > latest) throw new UserError(`--as-of ${asOf} is after the latest completed session ${latest} (no future data)`);
  return isTradingDay(asOf) ? asOf : sessionOnOrBefore(asOf);
}

function out(g: GlobalOpts, human: string, data: unknown) {
  if (g.json) console.log(safeJson(redact(data)));
  else console.log(human);
}

async function ensureData(db: Db, cfg: Config, g: GlobalOpts, log: Logger, scope: { symbols?: string[] }): Promise<{ issues: number; providers: Providers | null }> {
  const has = await db.one('SELECT count(*)::INTEGER AS n FROM bars');
  if (cfg.mode === 'offline') {
    if (Number(has?.n ?? 0) > 0) return { issues: 0, providers: makeProviders(cfg, db) };
    log.info('offline: loading synthetic fixtures into the database (first run)');
    const prov = makeProviders(cfg, db);
    const r = await syncData(db, cfg, prov, log, { scope: 'market', historyYears: 10 });
    return { issues: r.issues.length, providers: prov };
  }
  if (g.offline) {
    if (Number(has?.n ?? 0) === 0) throw new UserError('--offline: local cache is empty; run data:sync first');
    return { issues: 0, providers: null };
  }
  const ids = new Map((await loadInstruments(db)).map((i) => [i.symbol, i.instrument_id]));
  const prov = makeProviders(cfg, db, ids);
  const r = await syncData(db, cfg, prov, log, scope.symbols ? { scope: 'symbols', symbols: scope.symbols, historyYears: 10 } : { scope: 'market', historyYears: 10 });
  return { issues: r.issues.length, providers: prov };
}

async function quotesFor(prov: Providers | null, symbols: string[], streamSeconds: number | undefined, log: Logger): Promise<{ quotes: Map<string, Quote>; note: string | null }> {
  if (!prov) return { quotes: new Map(), note: 'offline cache: no fresh quotes' };
  if (streamSeconds && prov.market.stream) {
    const s = await prov.market.stream(symbols, streamSeconds);
    log.info('stream finished', { messages: s.messages, trades: s.trades, errors: s.errors.length });
    const snap = await prov.market.getSnapshots(symbols.filter((x) => !s.quotes.has(x)));
    for (const [k, v] of snap.quotes) s.quotes.set(k, v);
    return { quotes: s.quotes, note: `stream ${streamSeconds}s feed=${prov.market.feed}; msgs=${s.messages}; out_of_order_dropped=${s.dropped_out_of_order}; dup=${s.duplicates}; errors=${s.errors.join(' | ') || 'none'}; REST catch-up for symbols without stream data` };
  }
  const r = await prov.market.getSnapshots(symbols);
  return { quotes: r.quotes, note: `REST snapshot feed=${prov.market.feed}${r.issues.length ? `; issues=${r.issues.length}` : ''}` };
}

async function resolveTickers(db: Db, raw: string[], asOf: string, cfg: Config): Promise<{ ids: Map<string, string>; unknown: string[] }> {
  const list: string[] = [];
  for (const t of raw) {
    if (t.toLowerCase().endsWith('.csv')) {
      const p = safeResolve(t, [cfg.user_dir, PROJECT_ROOT]);
      if (!fs.existsSync(p) || fs.statSync(p).size > 5_000_000) throw new UserError(`CSV not found or too large: ${t}`);
      const txt = fs.readFileSync(p, 'utf8');
      list.push(...txt.split(/[\r\n,;]+/).map((x) => x.trim()).filter((x) => x && x.toLowerCase() !== 'symbol' && x.toLowerCase() !== 'ticker'));
    } else list.push(...t.split(','));
  }
  const ids = new Map<string, string>();
  const unknown: string[] = [];
  for (const t of [...new Set(list.map((x) => x.trim().toUpperCase()).filter(Boolean))]) {
    const id = await resolveSymbol(db, t, asOf);
    if (id) ids.set(t, id);
    else unknown.push(t);
  }
  return { ids, unknown };
}

async function regimeFor(db: Db, cfg: Config, asOf: string) {
  const a = await buildAnalysis(db, cfg, asOf);
  const rows = a.rows.filter((r) => ['MAIN', 'EMERGING', 'MISSING_DATA'].includes(r.branch));
  const b = breadthHistory(rows, a.benchSeries?.dates ?? []);
  return { a, regime: marketRegime(a, b, cfg) };
}

function action(fn: (...args: never[]) => Promise<void>) {
  return async (...args: unknown[]) => {
    const t0 = Date.now();
    try {
      await (fn as (...a: unknown[]) => Promise<void>)(...args);
      if (process.env.MI_STATS === '1') console.error(`[stats] elapsed ${((Date.now() - t0) / 1000).toFixed(1)}s, peak RSS ${(process.resourceUsage().maxRSS / 1024).toFixed(0)} MB`);
    } catch (e) {
      if (e instanceof UserError) {
        console.error(`Ошибка: ${e.message}`);
        process.exitCode = 2;
      } else {
        console.error(`Сбой: ${(e as Error).message}`);
        if (process.env.MI_DEBUG) console.error((e as Error).stack);
        process.exitCode = 1;
      }
    }
  };
}

program
  .command('doctor')
  .description('check environment, capabilities, keys (never printed), budget')
  .action(
    action(async () => {
      const { g, cfg } = ctx();
      const checks: { check: string; status: 'OK' | 'WARN' | 'BLOCKED' | 'FAIL'; detail: string }[] = [];
      const major = Number(process.versions.node.split('.')[0]);
      checks.push({ check: 'node', status: major >= 22 ? 'OK' : 'FAIL', detail: process.versions.node });
      checks.push({ check: 'profile', status: 'OK', detail: `${g.profile} (mode=${cfg.mode})` });
      for (const [k, need] of [
        ['ALPACA_API_KEY_ID', 'market data (live)'],
        ['ALPACA_API_SECRET_KEY', 'market data (live)'],
        ['SEC_USER_AGENT', 'SEC EDGAR (live)'],
        ['FRED_API_KEY', 'macro (live)'],
        ['EIA_API_KEY', 'energy (optional)'],
      ] as const)
        checks.push({ check: `env ${k}`, status: process.env[k] ? 'OK' : cfg.mode === 'live' ? 'BLOCKED' : 'WARN', detail: process.env[k] ? 'set (value hidden)' : `not set — ${need}` });
      checks.push({ check: 'trading endpoints', status: FORBIDDEN_HOSTS.some((h) => ALLOWED_HOSTS.has(h)) ? 'FAIL' : 'OK', detail: 'no brokerage/trading hosts in allowlist' });
      checks.push({ check: 'paid services', status: 'OK', detail: 'none activated by default; Alpaca feed=' + cfg.providers.alpaca_feed });
      try {
        const db = await openDb(cfg);
        const v = await db.schemaVersion();
        const n = await db.one(`SELECT (SELECT count(*) FROM instruments)::INTEGER AS i, (SELECT count(*) FROM bars)::INTEGER AS b, (SELECT max(session_date)::VARCHAR FROM bars) AS last, (SELECT count(*) FROM provider_audit)::INTEGER AS audits`);
        checks.push({ check: 'database', status: 'OK', detail: `${dbFile(cfg)} schema v${v}; instruments=${n?.i}, bars=${n?.b}, last bar=${n?.last ?? 'none'}` });
        const sz = fs.existsSync(dbFile(cfg)) ? fs.statSync(dbFile(cfg)).size : 0;
        checks.push({ check: 'disk', status: sz < 20e9 ? 'OK' : 'WARN', detail: `db ${(sz / 1e6).toFixed(1)} MB` });
        const audits = await db.all(`SELECT provider, capability, status, checked_at::VARCHAR AS at FROM provider_audit ORDER BY checked_at DESC LIMIT 20`);
        for (const a of audits) checks.push({ check: `audit ${a.provider}:${a.capability}`, status: a.status === 'VERIFIED_LIVE' ? 'OK' : 'WARN', detail: `${a.status} at ${a.at}` });
        db.close();
      } catch (e) {
        checks.push({ check: 'database', status: 'FAIL', detail: (e as Error).message });
      }
      checks.push({ check: 'memory', status: 'OK', detail: `rss ${(process.memoryUsage().rss / 1e6).toFixed(0)} MB (target scanner < 8 GB)` });
      if (cfg.risk.account_equity === null) checks.push({ check: 'risk config', status: 'WARN', detail: 'account_equity not set: analytic levels only (set in user/config.json)' });
      out(g, checks.map((c) => `${c.status.padEnd(7)} ${c.check.padEnd(28)} ${c.detail}`).join('\n'), checks);
      if (checks.some((c) => c.status === 'FAIL')) process.exitCode = 1;
    }),
  );

program
  .command('setup')
  .description('run migrations, create user templates; no trading')
  .action(
    action(async () => {
      const { g, cfg } = ctx();
      backupDbFile(dbFile(cfg), path.join(cfg.data_dir, '..', 'backups'), 'pre-migrate');
      const db = await Db.open(dbFile(cfg));
      const applied = await db.migrate();
      db.close();
      const t = writeTemplates(cfg.user_dir);
      out(g, `Миграции: ${applied.length ? applied.join(',') : 'актуальны'}; шаблоны: ${t.join(', ')}`, { applied, templates: t });
    }),
  );

program
  .command('data:sync')
  .description('incremental sync: universe, daily bars, corporate actions, SEC facts, macro')
  .addOption(new Option('--scope <scope>', 'market | symbols').default('market').choices(['market', 'symbols']))
  .option('--symbols <list>', 'comma separated symbols for --scope symbols')
  .option('--history-years <n>', 'history depth for first load', '10')
  .option('--skip-fundamentals')
  .option('--skip-macro')
  .action(
    action(async (o: { scope: 'market' | 'symbols'; symbols?: string; historyYears: string; skipFundamentals?: boolean; skipMacro?: boolean }) => {
      const { g, cfg, log } = ctx();
      if (g.offline && cfg.mode === 'live') throw new UserError('data:sync with --offline makes no sense');
      const years = Number(o.historyYears);
      if (!(years > 0 && years <= 40)) throw new UserError('--history-years must be in (0, 40]');
      const db = await openDb(cfg);
      try {
        const ids = new Map((await loadInstruments(db)).map((i) => [i.symbol, i.instrument_id]));
        const prov = makeProviders(cfg, db, ids);
        const r = await syncData(db, cfg, prov, log, { scope: o.scope, symbols: o.symbols?.split(','), historyYears: years, skipFundamentals: o.skipFundamentals, skipMacro: o.skipMacro, dryRun: g.dryRun });
        await db.setState('last_sync_report', safeJson(redact(r), 0));
        out(g, `sync ${r.status}: instruments=${r.universe.instruments}, bars +${r.bars.inserted} (revised ${r.bars.revised}), actions=${r.actions}, facts +${r.fundamentals.facts}, macro obs=${r.macro.observations}, issues=${r.issues.length}${prov.blocked.length ? `\nBLOCKED: ${prov.blocked.join('; ')}` : ''}`, r);
        if (r.status === 'FAILED') process.exitCode = 1;
      } finally {
        db.close();
      }
    }),
  );

program
  .command('scan:market')
  .description('global market scan: regime, breadth, sectors, independent screens, candidate batches, prompts')
  .addOption(new Option('--profile-scan <name>', 'screening profile label').default('balanced'))
  .option('--nominate <list>', 'extra tickers to include in candidates (comma separated)')
  .action(
    action(async (o: { profileScan: string; nominate?: string }) => {
      const { g, cfg, log } = ctx();
      const db = await openDb(cfg);
      try {
        const sync = await ensureData(db, cfg, g, log, {});
        const asOf = resolveAsOf(cfg, g.asOf);
        log.info('analysis', { asOf });
        const a = await buildAnalysis(db, cfg, asOf);
        const w = new ReportWriter(cfg.reports_dir, g.runId ?? newRunId('market'), 'market');
        const res = await writeMarketReport(db, cfg, a, w, { profile: `${g.profile}/${o.profileScan}`, syncIssues: sync.issues, nominated: o.nominate?.split(',') });
        if (!g.dryRun) {
          await db.insert(
            'features',
            { instrument_id: 'VARCHAR', as_of: 'DATE', feature_version: 'VARCHAR', values: 'JSON' },
            a.rows.map((r) => ({ instrument_id: r.instrument_id, as_of: asOf, feature_version: 'fv1', values: safeJson({ rs_percentile: r.rs_percentile, price: r.price, fund: r.fund, val: r.val, branch: r.branch }, 0) })),
            'replace',
          );
          await db.run(`INSERT OR REPLACE INTO runs VALUES ($1, $2, 'market', NULL, $3::DATE, now(), $4, NULL, $5)`, [w.runId, cfg.mode, asOf, res.status, res.dir]);
        }
        out(g, `Отчет: ${res.dir}\nСтатус: ${res.status}; режим рынка: ${res.regime.label}; кандидатов: ${res.screen.candidates.length} в ${res.screen.batches.length} batch`, { dir: res.dir, status: res.status, regime: res.regime.label, candidates: res.screen.candidates.length });
      } finally {
        db.close();
      }
    }),
  );

program
  .command('research')
  .description('company dossiers for tickers (or CSV files with tickers)')
  .argument('<tickers...>')
  .option('--stream-seconds <n>', 'optional short WebSocket window for fresh quotes')
  .action(
    action(async (tickers: string[], o: { streamSeconds?: string }) => {
      const { g, cfg, log } = ctx();
      const db = await openDb(cfg);
      try {
        const pre = tickers.flatMap((t) => (t.endsWith('.csv') ? [] : t.split(','))).map((t) => t.toUpperCase());
        const sync = await ensureData(db, cfg, g, log, { symbols: pre.length ? pre : undefined });
        const asOf = resolveAsOf(cfg, g.asOf);
        const { ids, unknown } = await resolveTickers(db, tickers, asOf, cfg);
        if (ids.size > 200) throw new UserError('more than 200 tickers: split into batches');
        const { a, regime } = await regimeFor(db, cfg, asOf);
        const rows = [...new Set(ids.values())].map((id) => a.rows.find((r) => r.instrument_id === id)!).filter(Boolean);
        const q = await quotesFor(sync.providers, rows.map((r) => r.symbol), o.streamSeconds ? Number(o.streamSeconds) : undefined, log);
        const w = new ReportWriter(cfg.reports_dir, g.runId ?? newRunId('research'), 'research');
        if (!g.dryRun) await saveQuotes(db, [...q.quotes.values()].map((x) => ({ ...x, instrument_id: x.instrument_id || (ids.get(x.symbol) ?? '') })), w.runId);
        const dir = await writeResearchReport(w, db, cfg, a, rows, unknown, regime.label, q.quotes, runNow(cfg), g.profile);
        out(g, `Досье: ${dir}${unknown.length ? `\nНеизвестные тикеры: ${unknown.join(', ')}` : ''}`, { dir, tickers: rows.map((r) => r.symbol), unknown });
      } finally {
        db.close();
      }
    }),
  );

program
  .command('watchlist:add')
  .description('add owner-approved tickers to the watchlist')
  .argument('<tickers...>')
  .option('--reason <text>', 'why (your words)', 'owner approved after AI audit')
  .option('--review-due <date>', 'YYYY-MM-DD')
  .action(
    action(async (tickers: string[], o: { reason: string; reviewDue?: string }) => {
      const { g, cfg } = ctx();
      const db = await openDb(cfg);
      try {
        const { ids, unknown } = await resolveTickers(db, tickers, latestSessionFor(cfg), cfg);
        for (const [sym, id] of ids) if (!g.dryRun) await db.run(`INSERT OR REPLACE INTO watchlist VALUES ($1, $2, NULL, 'ACTIVE', $3, now(), $4::DATE)`, [sym, id, o.reason.slice(0, 500), o.reviewDue ?? null]);
        out(g, `Добавлено: ${[...ids.keys()].join(', ') || '-'}${unknown.length ? `; неизвестные (сначала data:sync/research): ${unknown.join(', ')}` : ''}`, { added: [...ids.keys()], unknown });
        if (unknown.length && !ids.size) process.exitCode = 2;
      } finally {
        db.close();
      }
    }),
  );

program
  .command('watchlist:remove')
  .argument('<tickers...>')
  .action(
    action(async (tickers: string[]) => {
      const { g, cfg } = ctx();
      const db = await openDb(cfg);
      try {
        for (const t of tickers) if (!g.dryRun) await db.run(`UPDATE watchlist SET status = 'REMOVED' WHERE symbol = $1`, [t.toUpperCase()]);
        out(g, `Помечены REMOVED: ${tickers.join(', ')}`, { removed: tickers });
      } finally {
        db.close();
      }
    }),
  );

program
  .command('scan:entries')
  .description('technical setups, fresh snapshot, risk scenarios for watchlist/tickers')
  .option('--watchlist', 'use active watchlist')
  .option('--ticker <list>', 'comma separated tickers')
  .option('--stream-seconds <n>', 'short bounded WebSocket window (e.g. 30)')
  .action(
    action(async (o: { watchlist?: boolean; ticker?: string; streamSeconds?: string }) => {
      const { g, cfg, log } = ctx();
      const db = await openDb(cfg);
      try {
        let tickers = o.ticker ? o.ticker.split(',') : [];
        if (o.watchlist || !tickers.length) tickers = [...tickers, ...(await db.all(`SELECT symbol FROM watchlist WHERE status = 'ACTIVE' ORDER BY symbol`)).map((r) => r.symbol as string)];
        if (!tickers.length) throw new UserError('watchlist is empty: npm run watchlist:add -- TICKER, or pass --ticker');
        const sync = await ensureData(db, cfg, g, log, { symbols: tickers.map((t) => t.toUpperCase()) });
        const asOf = resolveAsOf(cfg, g.asOf);
        const { ids, unknown } = await resolveTickers(db, tickers, asOf, cfg);
        const { a, regime } = await regimeFor(db, cfg, asOf);
        const rows = [...new Set(ids.values())].map((id) => a.rows.find((r) => r.instrument_id === id)!).filter(Boolean);
        const q = await quotesFor(sync.providers, rows.map((r) => r.symbol), o.streamSeconds ? Number(o.streamSeconds) : undefined, log);
        const positions = (await replayPositions(db)).filter((p) => p.status === 'OPEN');
        let openRisk = 0;
        const sectorExp = new Map<string, number>();
        for (const p of positions) {
          const r = a.rows.find((x) => x.symbol === p.symbol);
          const mark = r?.last_close_raw ?? 0;
          if (p.confirmed_stop) openRisk += Math.max(0, p.qty.toNumber() * (mark - p.confirmed_stop.toNumber()));
          else openRisk += p.qty.toNumber() * mark; // unknown stop: whole position at risk
          sectorExp.set(r?.sector ?? 'Unknown', (sectorExp.get(r?.sector ?? 'Unknown') ?? 0) + p.qty.toNumber() * mark);
        }
        const w = new ReportWriter(cfg.reports_dir, g.runId ?? newRunId('entries'), 'entries');
        if (!g.dryRun) await saveQuotes(db, [...q.quotes.values()].map((x) => ({ ...x, instrument_id: x.instrument_id || (ids.get(x.symbol) ?? '') })), w.runId);
        const dir = await writeEntriesReport(w, db, cfg, a, { rows, unknown, quotes: q.quotes, streamNote: q.note, openRiskUsd: openRisk, sectorExposure: sectorExp, regime: regime.label, nowIso: runNow(cfg), profile: g.profile });
        out(g, `Отчет входов: ${dir}`, { dir, tickers: rows.map((r) => r.symbol), unknown });
      } finally {
        db.close();
      }
    }),
  );

program
  .command('position:plan')
  .description('compute position size for a planned entry/stop (no order is sent)')
  .requiredOption('--file <path>', 'user/plan.json')
  .action(
    action(async (o: { file: string }) => {
      const { g, cfg } = ctx();
      const plan = parseOrThrow(PlanSchema, readJsonFile(o.file, [cfg.user_dir, PROJECT_ROOT]), 'plan');
      const db = await openDb(cfg);
      try {
        const positions = (await replayPositions(db)).filter((p) => p.status === 'OPEN');
        const openRisk = positions.reduce((t, p) => t + (p.confirmed_stop && p.avg_entry ? Math.max(0, p.qty.toNumber() * (p.avg_entry.toNumber() - p.confirmed_stop.toNumber())) : p.qty.toNumber() * (p.avg_entry?.toNumber() ?? 0)), 0);
        const r = sizePosition({ entry: plan.entry, stop: plan.stop, equity: cfg.risk.account_equity, cash: cfg.risk.available_cash, openRiskUsd: openRisk, risk: cfg.risk });
        out(g, `${plan.ticker}: ${r.status} qty=${r.quantity} risk/share=${r.risk_per_share} total risk=${r.total_risk} notional=${r.notional} binding=${r.binding_constraint} ${r.reasons.join(';')}\nЭто расчет, не ордер. Проверьте котировку и комиссии у брокера.`, { plan, sizing: r });
      } finally {
        db.close();
      }
    }),
  );

async function ledgerCmd(file: string, kind: 'fill' | 'stop' | 'close' | 'reversal') {
  const { g, cfg } = ctx();
  const raw = readJsonFile(file, [cfg.user_dir, PROJECT_ROOT]);
  backupDbFile(dbFile(cfg), path.join(cfg.data_dir, '..', 'backups'), `pre-${kind}`);
  const db = await openDb(cfg);
  try {
    let res: string;
    if (kind === 'fill') {
      const f = parseOrThrow(FillSchema, raw, 'fill');
      const id = await resolveSymbol(db, f.ticker);
      if (!id) throw new UserError(`Unknown ticker ${f.ticker}: run research/data:sync first`);
      res = g.dryRun ? 'DRY_RUN' : await recordFill(db, f, id);
    } else if (kind === 'stop') res = g.dryRun ? 'DRY_RUN' : await recordStop(db, parseOrThrow(StopSchema, raw, 'stop confirmation'));
    else if (kind === 'close') res = g.dryRun ? 'DRY_RUN' : await recordClose(db, parseOrThrow(CloseSchema, raw, 'close fill'));
    else res = g.dryRun ? 'DRY_RUN' : await recordReversal(db, parseOrThrow(ReversalSchema, raw, 'reversal'));
    await db.checkpoint();
    out(g, `${kind}: ${res}${res === 'DUPLICATE' ? ' (external_id already recorded; nothing changed)' : ''}`, { kind, result: res });
  } finally {
    db.close();
  }
}

program.command('position:add').description('record a manual (paper/real) BUY fill with immutable passport').requiredOption('--file <path>').action(action(async (o: { file: string }) => ledgerCmd(o.file, 'fill')));
program.command('position:stop').description('record a broker stop YOU verified (CONFIRMED != sent by script)').requiredOption('--file <path>').action(action(async (o: { file: string }) => ledgerCmd(o.file, 'stop')));
program.command('position:close').description('record a manual SELL fill (partial or full)').requiredOption('--file <path>').action(action(async (o: { file: string }) => ledgerCmd(o.file, 'close')));
program.command('position:reverse').description('record a reversal of an erroneous transaction (no edits)').requiredOption('--file <path>').action(action(async (o: { file: string }) => ledgerCmd(o.file, 'reversal')));

program
  .command('review:portfolio')
  .description('portfolio guardian review: thesis vs now, stop proposals, risk stress, prompts 08/09')
  .option('--ticker <symbol>', 'single position')
  .option('--paper', 'paper ledger only')
  .option('--real', 'real (manually recorded) ledger only')
  .option('--stream-seconds <n>')
  .action(
    action(async (o: { ticker?: string; paper?: boolean; real?: boolean; streamSeconds?: string }) => {
      const { g, cfg, log } = ctx();
      if (o.paper && o.real) throw new UserError('choose --paper or --real, not both');
      const db = await openDb(cfg);
      try {
        const mode = o.paper ? 'paper' : o.real ? 'real' : 'all';
        let positions = await replayPositions(db, mode === 'all' ? undefined : mode);
        if (o.ticker) positions = positions.filter((p) => p.symbol === o.ticker!.toUpperCase());
        const syms = [...new Set(positions.filter((p) => p.status === 'OPEN').map((p) => p.symbol))];
        const sync = await ensureData(db, cfg, g, log, { symbols: syms.length ? syms : undefined });
        const asOf = resolveAsOf(cfg, g.asOf);
        const { a } = await regimeFor(db, cfg, asOf);
        const q = await quotesFor(sync.providers, syms, o.streamSeconds ? Number(o.streamSeconds) : undefined, log);
        const last = await db.one(`SELECT max(created_at)::VARCHAR AS t FROM runs WHERE report_type = 'portfolio'`);
        const w = new ReportWriter(cfg.reports_dir, g.runId ?? newRunId('portfolio'), 'portfolio');
        const dir = await writePortfolioReport(w, db, cfg, a, { positions, quotes: q.quotes, nowIso: runNow(cfg), profile: g.profile, mode, streamNote: q.note, sinceLastReview: (last?.t as string) ?? null });
        if (!g.dryRun) await db.run(`INSERT OR REPLACE INTO runs VALUES ($1, $2, 'portfolio', NULL, $3::DATE, now(), 'COMPLETE', NULL, $4)`, [w.runId, cfg.mode, asOf, dir]);
        out(g, `Обзор портфеля: ${dir}`, { dir, positions: positions.length });
      } finally {
        db.close();
      }
    }),
  );

program
  .command('thesis:import')
  .description('import an owner-reviewed AI/owner review (opinion; never changes ledger or confirmed stops)')
  .requiredOption('--file <path>')
  .action(
    action(async (o: { file: string }) => {
      const { g, cfg } = ctx();
      const rv = parseOrThrow(ReviewImportSchema, readJsonFile(o.file, [cfg.user_dir, PROJECT_ROOT]), 'review');
      const db = await openDb(cfg);
      try {
        const queued: string[] = [];
        for (const t of rv.tickers) if (!(await resolveSymbol(db, t))) queued.push(t);
        if (rv.position_id && !(await db.one('SELECT 1 FROM positions WHERE position_id = $1', [rv.position_id]))) throw new UserError(`Unknown position ${rv.position_id}`);
        if (await db.one('SELECT 1 FROM reviews WHERE review_id = $1', [rv.review_id])) {
          out(g, 'DUPLICATE review_id; nothing changed', { result: 'DUPLICATE' });
          return;
        }
        if (!g.dryRun) {
          await db.run(`INSERT INTO reviews VALUES ($1, $2, $3, $4, $5::JSON, $6::TIMESTAMP)`, [rv.review_id, rv.thesis_id ?? null, rv.position_id ?? null, rv.source, JSON.stringify({ ...rv, unknown_tickers_queued_for_research: queued }), rv.created_at]);
          if (rv.thesis_revision && rv.position_id) {
            const v = await db.one(`SELECT coalesce(max(version), 0)::INTEGER AS v FROM theses WHERE thesis_id = $1`, [rv.position_id]);
            await db.run(`INSERT INTO theses VALUES ($1, $2, $3, $4::JSON, now())`, [rv.position_id, Number(v?.v ?? 0) + 1, rv.position_id, JSON.stringify(rv.thesis_revision)]);
          }
        }
        out(g, `Импортировано (мнение, не данные провайдера). Неизвестные тикеры в очереди на research: ${queued.join(', ') || 'нет'}`, { result: 'RECORDED', queued });
      } finally {
        db.close();
      }
    }),
  );

program
  .command('themes:import')
  .description('import owner-defined themes with evidence (user/themes.json)')
  .requiredOption('--file <path>')
  .action(
    action(async (o: { file: string }) => {
      const { g, cfg } = ctx();
      const Theme = z.object({
        theme_id: z.string().regex(/^[a-z0-9_-]{2,60}$/),
        name: z.string().min(2),
        definition: z.string().min(5),
        value_chain: z.array(z.string()).default([]),
        demand_drivers: z.array(z.string()).default([]),
        risks: z.array(z.string()).default([]),
        evidence: z.array(z.object({ url: z.string().url(), date: z.string() })).default([]),
        status: z.enum(['emerging', 'expanding', 'mature', 'possible_overheat', 'deteriorating', 'unknown']),
        valid_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        links: z.array(z.object({ ticker: z.string(), exposure_order: z.number().int().min(1).max(3), exposure_type: z.string(), evidence: z.string().min(5), evidence_date: z.string(), confidence: z.enum(['HIGH', 'MEDIUM', 'LOW', 'UNKNOWN']) })).default([]),
      });
      const themes = parseOrThrow(z.array(Theme), readJsonFile(o.file, [cfg.user_dir, PROJECT_ROOT]), 'themes');
      const db = await openDb(cfg);
      try {
        const unknown: string[] = [];
        for (const t of themes) {
          if (g.dryRun) continue;
          await db.run(`INSERT OR REPLACE INTO themes VALUES ($1, $2, $3::JSON, $4, $5::DATE, now())`, [t.theme_id, t.name, JSON.stringify(t), t.status, t.valid_from]);
          for (const l of t.links) {
            const id = await resolveSymbol(db, l.ticker);
            const iss = id ? await db.one('SELECT issuer_id FROM instruments WHERE instrument_id = $1', [id]) : undefined;
            if (!iss?.issuer_id) {
              unknown.push(l.ticker);
              continue;
            }
            await db.run(`INSERT OR REPLACE INTO theme_links VALUES ($1, $2, $3, $4, $5, $6::DATE, $7, $8::DATE)`, [t.theme_id, iss.issuer_id as string, l.exposure_order, l.exposure_type, l.evidence, l.evidence_date, l.confidence, t.valid_from]);
          }
        }
        out(g, `Темы: ${themes.length}; неизвестные тикеры: ${unknown.join(', ') || 'нет'}`, { themes: themes.length, unknown });
      } finally {
        db.close();
      }
    }),
  );

program
  .command('backtest')
  .description('research replay of a quantitative strategy (limited retrospective without PIT universe)')
  .addOption(new Option('--strategy <id>', 'strategy').default('darvas').choices(['darvas']))
  .requiredOption('--from <date>')
  .requiredOption('--to <date>')
  .action(
    action(async (o: { strategy: string; from: string; to: string }) => {
      const { g, cfg, log } = ctx();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(o.from) || !/^\d{4}-\d{2}-\d{2}$/.test(o.to) || o.from >= o.to) throw new UserError('--from/--to must be YYYY-MM-DD with from < to');
      const db = await openDb(cfg);
      try {
        await ensureData(db, cfg, { ...g, offline: cfg.mode === 'live' ? true : g.offline }, log, {});
        // Backtest uses the as-of = --to so no later data/adjustments enter the replay.
        const asOf = resolveAsOf(cfg, o.to);
        const a = await buildAnalysis(db, cfg, asOf, { historyYears: 30 });
        const w = new ReportWriter(cfg.reports_dir, g.runId ?? newRunId('backtest'), 'backtest');
        const dir = await writeBacktestReport(w, db, cfg, a, o.from, asOf, g.profile);
        out(g, `Backtest: ${dir}\n(PARTIAL: retrospective без PIT-вселенной — см. backtest_summary.md)`, { dir });
      } finally {
        db.close();
      }
    }),
  );

program
  .command('export:parquet')
  .description('export bars to Parquet partitioned by interval/year (local analysis)')
  .action(
    action(async () => {
      const { g, cfg } = ctx();
      const db = await openDb(cfg);
      try {
        const dir = path.join(cfg.data_dir, 'parquet', 'bars').replace(/\\/g, '/');
        fs.mkdirSync(dir, { recursive: true });
        await db.run(`COPY (SELECT *, year(session_date) AS year FROM bars) TO '${dir}' (FORMAT PARQUET, PARTITION_BY (interval, year), OVERWRITE_OR_IGNORE)`);
        out(g, `Parquet: ${dir}`, { dir });
      } finally {
        db.close();
      }
    }),
  );

program
  .command('templates')
  .description('(re)create JSON templates with fictional examples in user/templates')
  .action(
    action(async () => {
      const { g, cfg } = ctx();
      const t = writeTemplates(cfg.user_dir, true);
      out(g, `Шаблоны: ${t.join(', ')}`, { templates: t });
    }),
  );

program.parseAsync(process.argv).catch((e) => {
  console.error((e as Error).message);
  process.exitCode = 1;
});
