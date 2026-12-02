import { defineConfig } from 'vitest/config';

// Coverage thresholds: 85% lines for critical finance/risk/strategy modules (spec §15).
// Branch thresholds are not enforced yet (see docs/test-report.md for actual branch numbers).
export default defineConfig({
  test: {
    testTimeout: 120000,
    hookTimeout: 120000,
    pool: 'forks',
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text-summary', 'json-summary'],
      thresholds: {
        'src/analytics/**': { lines: 85 },
        'src/strategies/**': { lines: 85 },
        'src/portfolio/**': { lines: 85 },
        'src/screening/**': { lines: 85 },
        'src/normalization/**': { lines: 85 },
        'src/backtest/engine.ts': { lines: 85 },
      },
    },
  },
});
