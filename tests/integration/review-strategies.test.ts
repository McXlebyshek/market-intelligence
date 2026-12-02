import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../../src/core/config.js';
import { makeProviders } from '../../src/cli/providers.js';
import { syncData } from '../../src/cli/sync.js';
import { Logger } from '../../src/quality/io.js';
import { Db } from '../../src/storage/db.js';
import { buildAnalysis, type Analysis } from '../../src/screening/pipeline.js';
import { FIXTURE_END } from '../../src/fixtures/generator.js';
import { setupsFor } from '../../src/research/shared.js';
import { summarizeSetups } from '../../src/strategies/index.js';
import { evaluateCanSlim, evaluateEarningsReaction, evaluateMomentum, evaluatePullback, evaluateRelativeStrength, evaluateVcp } from '../../src/strategies/others.js';
import { reviewPosition, stopProposals } from '../../src/portfolio/review.js';
import { dec } from '../../src/portfolio/risk.js';
import type { PositionState } from '../../src/portfolio/ledger.js';
import { buyAndHold, momentumBaseline } from '../../src/backtest/engine.js';
import { writePortfolioReport } from '../../src/portfolio/review.js';
import { writeResearchReport } from '../../src/research/dossier.js';
import { writeEntriesReport } from '../../src/research/entries.js';
import { recordFill, recordStop, replayPositions } from '../../src/portfolio/ledger.js';
import { ReportWriter } from '../../src/reporting/writer.js';
import { FixtureProvider } from '../../src/providers/fixture.js';
import type { StrategyInput } from '../../src/strategies/types.js';

let db: Db;
let cfg: Config;
let tmp: string;
let a: Analysis;

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mi-rs-'));
  cfg = loadConfig({ profile: 'offline', overrides: { data_dir: tmp } });
  db = await Db.open(path.join(tmp, 'm.duckdb'));
  await db.migrate();
  await syncData(db, cfg, makeProviders(cfg, db), new Logger('t', true), { scope: 'market', historyYears: 10 });
  a = await buildAnalysis(db, cfg, FIXTURE_END);
}, 120000);
afterAll(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const inp = (sym: string, over: Partial<StrategyInput> = {}): StrategyInput => {
  const r = a.rows.find((x) => x.symbol === sym)!;
  return { symbol: sym, asOf: a.asOf, adj: r.series!.adj, price: r.price!, fund: r.fund, annualEps: r.annual_eps, filingDates: r.filing_dates, rsPercentile: r.rs_percentile, marketRegime: 'MIXED', cfg: cfg.strategies, ...over };
};

describe('strategy modules on synthetic market', () => {
  it('every module returns a valid contract for every priced stock; levels finite; available_at <= as_of', () => {
    const statuses = new Set(['FORMING', 'READY', 'TRIGGERED', 'FAILED', 'EXTENDED', 'WAIT', 'INVALID', 'INSUFFICIENT_DATA']);
    for (const r of a.rows.filter((x) => x.series && x.type !== 'ETF')) {
      const res = setupsFor(r, a, cfg, 'MIXED');
      for (const s of res) {
        expect(statuses.has(s.status)).toBe(true);
        expect(s.available_at <= a.asOf).toBe(true);
        for (const c of s.initial_stop_candidates) expect(Number.isFinite(c.price)).toBe(true);
        if (s.trigger !== null) expect(Number.isFinite(s.trigger)).toBe(true);
      }
      summarizeSetups(res);
    }
  });
  it('designed patterns are recognised', () => {
    expect(setupsFor(a.rows.find((x) => x.symbol === 'BOXR')!, a, cfg, 'MIXED').find((s) => s.strategy_id === 'darvas')!.status).toBe('TRIGGERED');
    const vcp = evaluateVcp(inp('VCPX'));
    expect(['READY', 'FORMING', 'TRIGGERED']).toContain(vcp.status);
    expect(vcp.evidence.volume_dry_up).toBe(true);
    const pb = evaluatePullback(inp('CLDW'));
    expect(['READY', 'TRIGGERED']).toContain(pb.status);
    expect(evaluatePullback(inp('DTLK')).status).toBe('INVALID');
    expect(evaluatePullback(inp('IPOB')).status).toBe('INSUFFICIENT_DATA');
  });
  it('momentum / RS / CAN SLIM / earnings proxy behave and flag missing data', () => {
    expect(evaluateMomentum(inp('NOVA', { rsPercentile: 0.95 })).status).toMatch(/READY|FORMING/);
    expect(evaluateMomentum(inp('IPOB')).status).toBe('INSUFFICIENT_DATA');
    expect(evaluateRelativeStrength(inp('DTLK'), -0.1).status).toBe('WAIT');
    expect(evaluateRelativeStrength(inp('IPOB'), null).status).toBe('INSUFFICIENT_DATA');
    const cs = evaluateCanSlim(inp('NOVA', { marketRegime: 'SUPPORTIVE' }));
    expect(cs.risk_flags).toContain('INCOMPLETE_PROXY');
    expect(cs.missing.some((m) => m.startsWith('I:'))).toBe(true);
    expect(evaluateCanSlim(inp('NOFN', { fund: null, rsPercentile: null, marketRegime: 'UNKNOWN' })).status).toBe('INSUFFICIENT_DATA');
    const er = evaluateEarningsReaction(inp('NOVA'));
    expect(er.risk_flags).toContain('NO_CONSENSUS_SURPRISE_DATA');
    expect(evaluateEarningsReaction(inp('NOFN')).status).toBe('INSUFFICIENT_DATA');
    const spike = evaluateEarningsReaction(inp('BIOX', { filingDates: [a.rows.find((x) => x.symbol === 'BIOX')!.series!.dates.at(-2)!] }));
    expect(spike.status).toBe('READY');
    const drop = evaluateEarningsReaction(inp('DRLX', { filingDates: [a.rows.find((x) => x.symbol === 'DRLX')!.series!.dates.at(-2)!] }));
    expect(drop.status).toBe('INVALID');
  });
  it('baselines', () => {
    const dates = a.benchSeries!.dates.slice(-300);
    const bh = buyAndHold(a.rows.find((r) => r.symbol === a.benchSymbol)!, dates, 1000);
    expect(bh[0]).toBe(1000);
    const mom = momentumBaseline(a.rows.filter((r) => r.branch === 'MAIN'), dates, 1000, 10);
    expect(mom.every((v) => Number.isFinite(v) && v > 0)).toBe(true);
  });
});

function pos(over: Partial<PositionState> = {}): PositionState {
  return { position_id: 'p', mode: 'paper', symbol: 'BOXR', instrument_id: a.rows.find((r) => r.symbol === 'BOXR')!.instrument_id, strategy: 'darvas', opened_at: '2026-07-01T14:35:00Z', passport: { initial_stop_candidate: '154.5', invalidation: ['x'] }, qty: dec(10), cost_basis: dec(1681), avg_entry: dec('168.1'), realized_pnl: dec(0), fees_total: dec(1), fills: [], confirmed_stop: dec('154.5'), stop_status: 'CONFIRMED', stop_confirmed_at: null, status: 'OPEN', closed_at: null, ...over };
}

describe('portfolio guardian rules', () => {
  const boxr = () => a.rows.find((r) => r.symbol === 'BOXR')!;
  it('stop proposals never lower the confirmed stop and stay below market', () => {
    const p = stopProposals(pos(), boxr(), boxr().last_close_raw, cfg);
    expect(p.length).toBe(3);
    for (const x of p) {
      expect(x.proposed!).toBeGreaterThanOrEqual(154.5);
      expect(x.proposed!).toBeLessThan(boxr().last_close_raw!);
    }
  });
  it('missing broker stop -> CHECK_BROKER; price below stop -> EXIT_REVIEW; split since entry -> CHECK_BROKER', () => {
    expect(reviewPosition(pos({ confirmed_stop: null, stop_status: 'NOT_SET' }), boxr(), undefined, a, cfg, '2026-11-30T22:00:00Z', false).action).toBe('CHECK_BROKER');
    expect(reviewPosition(pos({ confirmed_stop: dec(500) }), boxr(), undefined, a, cfg, '2026-11-30T22:00:00Z', false).action).toBe('EXIT_REVIEW');
    expect(reviewPosition(pos(), boxr(), undefined, a, cfg, '2026-11-30T22:00:00Z', true).action).toBe('CHECK_BROKER');
    expect(reviewPosition(pos(), undefined, undefined, a, cfg, '2026-11-30T22:00:00Z', false).action).toBe('INSUFFICIENT_DATA');
  });
  it('healthy trend proposes a raise; broken trend asks for exit review', () => {
    expect(reviewPosition(pos(), boxr(), undefined, a, cfg, '2026-11-30T22:00:00Z', false).action).toMatch(/RAISE_STOP|ADD_REVIEW/);
    const dt = a.rows.find((r) => r.symbol === 'DTLK')!;
    const r = reviewPosition(pos({ symbol: 'DTLK', instrument_id: dt.instrument_id, confirmed_stop: dec(1), avg_entry: dec(dt.last_close_raw! * 1.2), cost_basis: dec(dt.last_close_raw! * 12) }), dt, undefined, a, cfg, '2026-11-30T22:00:00Z', false);
    expect(['EXIT_REVIEW', 'REDUCE_REVIEW']).toContain(r.action);
    expect(r.unrealized!).toBeLessThan(0);
  });
});

describe('report writers (in-process)', () => {
  it('research, entries and portfolio reports are produced with consistent manifests', async () => {
    const rep = path.join(tmp, 'reports');
    const rows = ['BOXR', 'SPLT', 'IPOB'].map((s) => a.rows.find((r) => r.symbol === s)!);
    const q = (await new FixtureProvider().getSnapshots(rows.map((r) => r.symbol))).quotes;
    const d1 = await writeResearchReport(new ReportWriter(rep, 'T-research', 'research'), db, cfg, a, rows, ['NOPE'], 'MIXED', q, '2026-11-30T22:00:00Z', 'test');
    expect(fs.existsSync(path.join(d1, 'SPLT', 'price_daily.csv'))).toBe(true);
    const d2 = await writeEntriesReport(new ReportWriter(rep, 'T-entries', 'entries'), db, cfg, a, { rows, unknown: [], quotes: q, streamNote: null, openRiskUsd: 0, sectorExposure: new Map(), regime: 'MIXED', nowIso: '2026-11-30T22:00:00Z', profile: 'test' });
    expect(fs.readFileSync(path.join(d2, 'risk_scenarios.csv'), 'utf8')).toContain('BOXR');
    const passport = { thesis: 'test thesis text', strategy: 'darvas', horizon: '3m', invalidation: ['x'], review_due: '2026-12-31', sources: [], catalysts: [], scenarios: {}, counterarguments: [], initial_stop_candidate: '154.50', max_risk_usd: null, original_metrics: { close_raw: 168.5 } };
    const boxr = a.rows.find((r) => r.symbol === 'BOXR')!;
    const dt = a.rows.find((r) => r.symbol === 'DTLK')!;
    await recordFill(db, { external_id: 'w-1', owner_confirmed: true, mode: 'paper', position_id: 'w-p1', ticker: 'BOXR', side: 'BUY', quantity: '10', price: '168.10', fees: '1', executed_at: '2026-07-01T14:35:00Z', passport }, boxr.instrument_id);
    await recordStop(db, { external_id: 'w-s1', owner_confirmed: true, position_id: 'w-p1', stop_price: '154.50', status: 'CONFIRMED', evidence: 'test', effective_at: '2026-07-01T15:00:00Z' });
    await recordFill(db, { external_id: 'w-2', owner_confirmed: true, mode: 'paper', position_id: 'w-p2', ticker: 'DTLK', side: 'BUY', quantity: '5', price: String(dt.last_close_raw! * 1.3), fees: '1', executed_at: '2026-03-02T15:00:00Z', passport }, dt.instrument_id);
    const positions = await replayPositions(db, 'paper');
    const d3 = await writePortfolioReport(new ReportWriter(rep, 'T-portfolio', 'portfolio'), db, cfg, a, { positions, quotes: q, nowIso: '2026-11-30T22:00:00Z', profile: 'test', mode: 'paper', streamNote: null, sinceLastReview: null });
    const summary = fs.readFileSync(path.join(d3, 'portfolio_summary.md'), 'utf8');
    expect(summary).toContain('DTLK');
    expect(summary).toContain('CHECK_BROKER'); // DTLK has no confirmed stop
    const stress = fs.readFileSync(path.join(d3, 'risk_stress.csv'), 'utf8');
    expect(stress).toContain('correlation_60');
    expect(stress).toContain('UNKNOWN_NO_CONFIRMED_STOP');
    for (const d of [d1, d2, d3]) {
      const m = JSON.parse(fs.readFileSync(path.join(d, 'manifest.json'), 'utf8'));
      for (const f of m.files) expect(fs.existsSync(path.join(d, f.path))).toBe(true);
    }
  });
});
