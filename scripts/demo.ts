/**
 * One-command offline demo on SYNTHETIC data: runs the whole workflow through the real CLI.
 * Uses isolated folders under ./demo-output so it never touches your own data.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, 'demo-output');
fs.rmSync(out, { recursive: true, force: true });
const env = { ...process.env, MI_PROFILE: 'offline', MI_DATA_DIR: path.join(out, 'data'), MI_REPORTS_DIR: path.join(out, 'reports'), MI_USER_DIR: path.join(out, 'user'), MI_FORBID_NETWORK: '1' };
const tsx = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const run = (...args: string[]) => {
  console.log(`\n$ mi ${args.join(' ')}`);
  const r = spawnSync(process.execPath, [tsx, path.join(root, 'src/cli/main.ts'), '--quiet', ...args], { cwd: root, env, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`step failed (exit ${r.status})`);
    process.exit(r.status ?? 1);
  }
};
run('setup');
const t = (f: string) => path.join(out, 'user', 'templates', f);
run('scan:market');
run('research', 'BOXR', 'VCPX', 'NOVA');
run('watchlist:add', 'BOXR', 'VCPX', 'CLDW');
run('scan:entries', '--watchlist');
run('position:plan', '--file', t('plan.json'));
run('position:add', '--file', t('fill.json'));
run('review:portfolio');
run('position:stop', '--file', t('stop-confirmation.json'));
run('review:portfolio', '--paper');
run('backtest', '--strategy', 'darvas', '--from', '2022-01-03', '--to', '2026-11-30');
console.log(`\nГотово. Отчеты (SYNTHETIC): ${path.join(out, 'reports')}`);
