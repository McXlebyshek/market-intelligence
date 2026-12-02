/**
 * Offline end-to-end through the real CLI: bootstrap -> market report -> research -> watchlist -> entries ->
 * paper fill -> portfolio review -> stop confirmation -> close -> backtest. No network (MI_FORBID_NETWORK=1).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseCsv } from '../../src/quality/io.js';

const root = path.resolve(__dirname, '../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mi-e2e-'));
const env = { ...process.env, MI_DATA_DIR: path.join(tmp, 'data'), MI_REPORTS_DIR: path.join(tmp, 'reports'), MI_USER_DIR: path.join(tmp, 'user'), MI_FORBID_NETWORK: '1', MI_PROFILE: 'offline' };
const tsx = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');

function mi(...args: string[]) {
  const r = spawnSync(process.execPath, [tsx, path.join(root, 'src/cli/main.ts'), '--quiet', ...args], { cwd: root, env, encoding: 'utf8', timeout: 240000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function latest(type: string): string {
  return path.join(tmp, 'reports', fs.readFileSync(path.join(tmp, 'reports', `LATEST_${type}.txt`), 'utf8').trim());
}
function validateReport(dir: string) {
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  for (const f of ['00_README.md', 'data_quality.md', 'sources.csv', 'config_snapshot.json', 'ai_upload_index.md']) expect(fs.existsSync(path.join(dir, f)), f).toBe(true);
  expect(m.run_id).toBe(path.basename(dir));
  for (const f of m.files) {
    const p = path.join(dir, f.path);
    expect(fs.existsSync(p), f.path).toBe(true);
    if (f.kind === 'png') expect(fs.readFileSync(p).subarray(1, 4).toString()).toBe('PNG');
    if (f.kind === 'json') JSON.parse(fs.readFileSync(p, 'utf8'));
    if (f.kind === 'csv') expect(parseCsv(fs.readFileSync(p, 'utf8')).length).toBeGreaterThan(0);
    if (f.kind !== 'png') expect(fs.readFileSync(p, 'utf8')).not.toMatch(/\bNaN\b|"Infinity"|\[AS_OF\]|\[RUN_ID\]|\[FILES\]|\[TICKERS\]/);
  }
  expect(fs.readFileSync(path.join(dir, 'config_snapshot.json'), 'utf8')).not.toMatch(/ALPACA_API_SECRET_KEY=|api_key=[^[]/);
  return m;
}

beforeAll(() => {
  fs.mkdirSync(path.join(tmp, 'user'), { recursive: true });
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('offline E2E', () => {
  it('doctor and setup', () => {
    const d = mi('doctor');
    expect(d.code, d.err).toBe(0);
    expect(d.out).toContain('trading endpoints');
    const s = mi('setup');
    expect(s.code, s.err).toBe(0);
    expect(fs.existsSync(path.join(tmp, 'user', 'templates', 'fill.json'))).toBe(true);
  });
  it('invalid usage exits non-zero', () => {
    expect(mi('no-such-command').code).not.toBe(0);
    expect(mi('scan:market', '--as-of', '2099-01-01').code).toBe(2);
    expect(mi('backtest', '--from', '2026-01-01', '--to', '2025-01-01').code).toBe(2);
    expect(mi('position:add', '--file', '../../outside.json').code).toBe(2);
  });
  it('full workflow', () => {
    const m1 = mi('scan:market');
    expect(m1.code, m1.err).toBe(0);
    const mm = validateReport(latest('market'));
    expect(mm.status).toBe('COMPLETE');
    const idx = parseCsv(fs.readFileSync(path.join(latest('market'), '11_candidate_index.csv'), 'utf8'));
    const batchSyms = fs.readdirSync(path.join(latest('market'), '12_candidate_batches')).flatMap((f) => parseCsv(fs.readFileSync(path.join(latest('market'), '12_candidate_batches', f), 'utf8')).slice(1).map((r) => r[1]));
    expect(new Set(batchSyms)).toEqual(new Set(idx.slice(1).map((r) => r[1])));

    const older = mi('scan:market', '--as-of', '2025-06-30');
    expect(older.code, older.err).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(latest('market'), 'manifest.json'), 'utf8')).as_of).toBe('2025-06-30');

    const r = mi('research', 'BOXR', 'OLDT', 'NOPE');
    expect(r.code, r.err).toBe(0);
    const rm = validateReport(latest('research'));
    expect(rm.status).toBe('PARTIAL');
    expect(fs.existsSync(path.join(latest('research'), 'NEWT', 'overview.md'))).toBe(true); // OLDT resolved via symbol history

    expect(mi('watchlist:add', 'BOXR', 'VCPX').code).toBe(0);
    const e = mi('scan:entries', '--watchlist');
    expect(e.code, e.err).toBe(0);
    validateReport(latest('entries'));

    const u = path.join(tmp, 'user');
    for (const f of ['fill', 'stop-confirmation', 'close-fill', 'review']) fs.copyFileSync(path.join(u, 'templates', `${f}.json`), path.join(u, `${f}.json`));
    expect(mi('position:plan', '--file', path.join(u, 'templates', 'plan.json')).code).toBe(0);
    expect(mi('position:add', '--file', path.join(u, 'fill.json')).out).toContain('RECORDED');
    expect(mi('position:add', '--file', path.join(u, 'fill.json')).out).toContain('DUPLICATE');
    const p1 = mi('review:portfolio');
    expect(p1.code, p1.err).toBe(0);
    validateReport(latest('portfolio'));
    expect(fs.readFileSync(path.join(latest('portfolio'), 'portfolio_summary.md'), 'utf8')).toContain('CHECK_BROKER');
    expect(mi('position:stop', '--file', path.join(u, 'stop-confirmation.json')).out).toContain('RECORDED');
    mi('review:portfolio', '--paper');
    const sp = parseCsv(fs.readFileSync(path.join(latest('portfolio'), 'stop_proposals.csv'), 'utf8'));
    const h = sp[0]!;
    for (const row of sp.slice(1)) expect(Number(row[h.indexOf('proposed')])).toBeGreaterThanOrEqual(Number(row[h.indexOf('confirmed_stop')]));
    expect(mi('thesis:import', '--file', path.join(u, 'review.json')).code).toBe(0);
    expect(mi('position:close', '--file', path.join(u, 'close-fill.json')).out).toContain('RECORDED');

    const b = mi('backtest', '--strategy', 'darvas', '--from', '2022-01-03', '--to', '2026-11-30');
    expect(b.code, b.err).toBe(0);
    validateReport(latest('backtest'));
  }, 600000);
});
