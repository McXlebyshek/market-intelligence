import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../../src/core/config.js';
import { makeProviders } from '../../src/cli/providers.js';
import { syncData } from '../../src/cli/sync.js';
import { Logger, parseCsv } from '../../src/quality/io.js';
import { backupDbFile, Db } from '../../src/storage/db.js';
import { cutoffUtc, ingestBars, loadBars, loadMacro } from '../../src/storage/repository.js';
import { buildAnalysis } from '../../src/screening/pipeline.js';
import { runScreens } from '../../src/screening/screen.js';
import { FIXTURE_END, generateFixtures } from '../../src/fixtures/generator.js';
import { prepare, runBacktest, metrics } from '../../src/backtest/engine.js';
import { recordClose, recordFill, recordReversal, recordStop, replayPositions } from '../../src/portfolio/ledger.js';
import { ReportWriter } from '../../src/reporting/writer.js';
import { writeMarketReport } from '../../src/reporting/market-report.js';

let db: Db;
let cfg: Config;
let tmp: string;

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mi-int-'));
  cfg = loadConfig({ profile: 'offline', overrides: { data_dir: tmp, reports_dir: path.join(tmp, 'reports'), user_dir: path.join(tmp, 'user') } });
  db = await Db.open(path.join(tmp, 'm.duckdb'));
  await db.migrate();
  const r = await syncData(db, cfg, makeProviders(cfg, db), new Logger('t', true), { scope: 'market', historyYears: 10 });
  expect(r.status).toBe('COMPLETE');
}, 120000);

afterAll(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('storage and PIT', () => {
  it('migrations are idempotent and versioned', async () => {
    expect(await db.migrate()).toEqual([]);
    expect(await db.schemaVersion()).toBe(1);
  });
  it('re-sync is idempotent (no duplicate bars)', async () => {
    const before = await db.one('SELECT count(*)::INTEGER AS n FROM bars');
    const r = await syncData(db, cfg, makeProviders(cfg, db), new Logger('t', true), { scope: 'market', historyYears: 10 });
    const after = await db.one('SELECT count(*)::INTEGER AS n FROM bars');
    expect(after!.n).toBe(before!.n);
    expect(r.bars.inserted).toBe(0);
    expect(await db.one(`SELECT count(*)::INTEGER AS n FROM (SELECT instrument_id, session_date, revision, count(*) c FROM bars GROUP BY ALL HAVING c > 1)`)).toEqual({ n: 0 });
  });
  it('late correction becomes a new revision visible only after it was fetched', async () => {
    const id = (await db.one(`SELECT instrument_id FROM instruments WHERE symbol = 'RAIL'`))!.instrument_id as string;
    const orig = await loadBars(db, id, FIXTURE_END, cutoffUtc(FIXTURE_END, 30));
    const last = orig[orig.length - 1]!;
    const res = await ingestBars(db, id, [{ ...last, close: last.close * 1.01 }], { provider: 'fixture', feed: 'fixture', fetchedAt: '2026-12-05T00:00:00.000Z', delayMinutes: 30 });
    expect(res.revised).toBe(1);
    const asOfThen = await loadBars(db, id, FIXTURE_END, cutoffUtc(FIXTURE_END, 30));
    expect(asOfThen[asOfThen.length - 1]!.close).toBe(last.close);
    const later = await loadBars(db, id, FIXTURE_END, '2026-12-06T00:00:00.000Z');
    expect(later[later.length - 1]!.close).toBeCloseTo(last.close * 1.01, 8);
  });
  it('macro uses only vintages known at as_of', async () => {
    const early = (await loadMacro(db, 'CPIAUCSL', '2026-07-20')).find((o) => o.date === '2026-06-01');
    const late = (await loadMacro(db, 'CPIAUCSL', '2026-09-01')).find((o) => o.date === '2026-06-01');
    expect(early && late).toBeTruthy();
    expect(late!.value).not.toBe(early!.value);
    expect(late!.vintage > early!.vintage).toBe(true);
    expect((await loadMacro(db, 'CPIAUCSL', '2026-07-01')).find((o) => o.date === '2026-06-01')).toBeUndefined();
  });
  it('historical as_of analysis never sees later bars or filings', async () => {
    const a = await buildAnalysis(db, cfg, '2025-06-30');
    for (const r of a.rows) {
      if (r.last_bar_date) expect(r.last_bar_date <= '2025-06-30').toBe(true);
      for (const p of r.pit) expect(p.available_at <= '2025-06-30').toBe(true);
    }
    const nova = a.rows.find((r) => r.symbol === 'NOVA')!;
    const fy24 = nova.pit.find((p) => p.metric === 'revenue' && p.fiscal_period === 'FY' && p.period_end === '2024-12-31')!;
    expect(fy24.quality).not.toBe('RESTATED'); // 10-K/A filed ~2025-07-29, not yet known
    const later = await buildAnalysis(db, cfg, '2025-09-30');
    expect(later.rows.find((r) => r.symbol === 'NOVA')!.pit.find((p) => p.metric === 'revenue' && p.fiscal_period === 'FY' && p.period_end === '2024-12-31')!.quality).toBe('RESTATED');
  });
  it('backup copies a closed database file (CLI backs up before opening)', async () => {
    const f = path.join(tmp, 'b.duckdb');
    const d2 = await Db.open(f);
    await d2.migrate();
    await d2.checkpoint();
    d2.close();
    const b = backupDbFile(f, path.join(tmp, 'backups'), 'test');
    expect(b && fs.existsSync(b)).toBe(true);
    const d3 = await Db.open(b!);
    expect(await d3.schemaVersion()).toBe(1);
    d3.close();
  });
});

describe('analysis, screening, report', () => {
  it('split stock has continuous adjusted history and symbol change keeps one instrument', async () => {
    const a = await buildAnalysis(db, cfg, FIXTURE_END);
    const splt = a.rows.find((r) => r.symbol === 'SPLT')!;
    const adj = splt.series!.adj.map((b) => b.close);
    const maxJump = Math.max(...adj.slice(1).map((c, i) => Math.abs(c / adj[i]! - 1)));
    expect(maxJump).toBeLessThan(0.2);
    expect(splt.flags.some((f) => f.startsWith('SPLIT_ADJUSTED'))).toBe(true);
    const hist = await db.all(`SELECT symbol FROM symbol_history WHERE instrument_id = (SELECT instrument_id FROM instruments WHERE symbol = 'NEWT') ORDER BY valid_from`);
    expect(hist.map((h) => h.symbol)).toEqual(['OLDT', 'NEWT']);
  });
  it('every instrument gets a branch; classes deduped; every candidate is in exactly one batch', async () => {
    const a = await buildAnalysis(db, cfg, FIXTURE_END);
    expect(a.rows.length).toBe(generateFixtures().instruments.length);
    const s = runScreens(a.rows, cfg);
    const inBatches = s.batches.flat();
    expect(new Set(inBatches).size).toBe(inBatches.length);
    expect(inBatches.sort()).toEqual(s.candidates.map((c) => c.symbol).sort());
    expect(s.candidates.filter((c) => c.symbol === 'DUOA' || c.symbol === 'DUOB').length).toBeLessThanOrEqual(1);
    for (const c of s.scored) {
      if (c.composite === null) continue;
      expect(c.composite).toBeGreaterThanOrEqual(0);
      expect(c.composite).toBeLessThanOrEqual(1);
    }
    const s2 = runScreens(a.rows, cfg);
    expect(s2.candidates).toEqual(s.candidates); // deterministic
  });
  it('market report: files valid, hashes match, no NaN, all companies present', async () => {
    const a = await buildAnalysis(db, cfg, FIXTURE_END);
    const w = new ReportWriter(cfg.reports_dir, 'TEST-market', 'market');
    const r = await writeMarketReport(db, cfg, a, w, { profile: 'test', syncIssues: 0 });
    const m = JSON.parse(fs.readFileSync(path.join(r.dir, 'manifest.json'), 'utf8'));
    expect(m.status).toBe('COMPLETE');
    for (const f of m.files) {
      const buf = fs.readFileSync(path.join(r.dir, f.path));
      expect(crypto.createHash('sha256').update(buf).digest('hex')).toBe(f.sha256);
      const t = buf.toString('utf8');
      if (f.kind === 'csv' || f.kind === 'json' || f.kind === 'md') expect(t).not.toMatch(/\bNaN\b|Infinity/);
      if (f.kind === 'json') JSON.parse(t);
      if (f.kind === 'csv') {
        const rows = parseCsv(t).filter((x) => x.length > 1 || x[0] !== '');
        for (const row of rows) expect(row.length).toBe(rows[0]!.length);
      }
    }
    const all = parseCsv(fs.readFileSync(path.join(r.dir, '10_all_companies.csv'), 'utf8'));
    expect(all.length - 1).toBe(a.rows.filter((x) => x.type !== 'ETF').length); // minus header
    const prompts = fs.readdirSync(path.join(r.dir, 'prompts'));
    expect(prompts.filter((p) => p.startsWith('02_batch')).length).toBe(r.screen.batches.length);
  });
});

describe('ledger', () => {
  it('records, deduplicates, reverses and replays with exact decimals', async () => {
    const passport = { thesis: 'test thesis text', strategy: 'darvas', horizon: '3m', invalidation: ['x'], review_due: '2026-12-31', sources: [], catalysts: [], scenarios: {}, counterarguments: [], initial_stop_candidate: '9.00', max_risk_usd: null, original_metrics: {} };
    const id = (await db.one(`SELECT instrument_id FROM instruments WHERE symbol = 'RAIL'`))!.instrument_id as string;
    const fill = { external_id: 'f-1', owner_confirmed: true as const, mode: 'paper' as const, position_id: 'p-1', ticker: 'RAIL', side: 'BUY' as const, quantity: '3', price: '10.10', fees: '1', executed_at: '2026-06-01T15:00:00Z', passport };
    expect(await recordFill(db, fill, id)).toBe('RECORDED');
    expect(await recordFill(db, fill, id)).toBe('DUPLICATE');
    await expect(recordFill(db, { ...fill, external_id: 'f-2', mode: 'real', passport: undefined }, id)).rejects.toThrow(/separate/);
    await expect(recordFill(db, { ...fill, external_id: 'f-3' }, id)).rejects.toThrow(/immutable/);
    expect(await recordFill(db, { ...fill, external_id: 'f-4', price: '10.20', passport: undefined }, id)).toBe('RECORDED');
    expect(await recordReversal(db, { external_id: 'r-1', owner_confirmed: true, position_id: 'p-1', reverses: 'f-4', reason: 'typo', effective_at: '2026-06-01T16:00:00Z' })).toBe('RECORDED');
    expect(await recordStop(db, { external_id: 's-1', owner_confirmed: true, position_id: 'p-1', stop_price: '9.00', status: 'CONFIRMED', evidence: 'checked', effective_at: '2026-06-01T16:00:00Z' })).toBe('RECORDED');
    await expect(recordClose(db, { external_id: 'c-0', owner_confirmed: true, position_id: 'p-1', quantity: '5', price: '11', fees: '1', executed_at: '2026-07-01T15:00:00Z' })).rejects.toThrow(/exceeds/);
    expect(await recordClose(db, { external_id: 'c-1', owner_confirmed: true, position_id: 'p-1', quantity: '1', price: '11.00', fees: '1', executed_at: '2026-07-01T15:00:00Z' })).toBe('RECORDED');
    const p = (await replayPositions(db)).find((x) => x.position_id === 'p-1')!;
    expect(p.qty.toString()).toBe('2');
    // cost basis 3*10.10+1 = 31.30; avg 10.4333..; realized = 11 - 1 - 10.4333.. = -0.4333..
    expect(p.realized_pnl.toFixed(6)).toBe('-0.433333');
    expect(p.confirmed_stop!.toString()).toBe('9');
    expect(p.opened_at.startsWith('2026-06-01')).toBe(true);
    expect(p.fees_total.toString()).toBe('2');
    expect(await recordClose(db, { external_id: 'c-2', owner_confirmed: true, position_id: 'p-1', quantity: '2', price: '12.00', fees: '1', executed_at: '2026-07-02T15:00:00Z' })).toBe('RECORDED');
    const closed = (await replayPositions(db)).find((x) => x.position_id === 'p-1')!;
    expect(closed.status).toBe('CLOSED');
    // conservation: realized = sells - buys - all fees
    expect(closed.realized_pnl.toFixed(6)).toBe((11 + 24 - 30.3 - 3).toFixed(6));
  });
});

describe('backtest', () => {
  it('runs deterministically with conservative fills and computes metrics', async () => {
    const a = await buildAnalysis(db, cfg, FIXTURE_END, { historyYears: 30 });
    const rows = a.rows.filter((r) => ['COMMON', 'ADR', 'REIT'].includes(r.type) && r.primary_class);
    const prm = { from: '2022-01-03', to: FIXTURE_END, initialCash: 100000, maxPositions: 5, riskPerTrade: 0.005, slippageBps: 10, fees: { per_share: 0.005, min_per_order: 1, max_pct_of_trade: 0.01 }, executionDelay: 0, maxExtensionAtr: 1, delistingHaircut: 0.3, minPrice: 5, requireVolume: false };
    const r1 = runBacktest(prepare(rows, cfg), a.benchSeries!.dates, prm);
    const r2 = runBacktest(prepare(rows, cfg), a.benchSeries!.dates, prm);
    expect(r1.equity).toEqual(r2.equity);
    for (const t of r1.trades) {
      expect(t.entry_date > t.signal_date).toBe(true); // next-session execution
      if (t.exit_reason === 'GAP_THROUGH_STOP') expect(t.exit_price!).toBeLessThanOrEqual(t.initial_stop * 10);
    }
    const m = metrics(r1.equity, r1.dates, r1.trades, r1.exposure, r1.costs);
    expect(m.trades).toBe(r1.trades.length);
    expect(Number.isFinite(m.max_drawdown!)).toBe(true);
    // cash conservation: final equity = initial + sum(pnl) (all positions closed at the end)
    const sum = r1.trades.reduce((t, x) => t + x.pnl!, 0);
    expect(r1.equity[r1.equity.length - 1]! - 100000).toBeCloseTo(sum, 0);
  });
});
