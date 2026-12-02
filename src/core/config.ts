import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const RiskSchema = z.object({
  account_equity: z.number().positive().nullable(),
  available_cash: z.number().nonnegative().nullable(),
  risk_per_trade_pct: z.number().positive().max(0.05),
  portfolio_open_risk_cap_pct: z.number().positive().max(0.2),
  max_position_notional_pct: z.number().positive().max(1),
  sector_theme_cap_pct: z.number().positive().max(1),
  min_order_notional: z.number().nonnegative(),
  max_spread_bps: z.number().positive(),
  slippage_bps: z.number().nonnegative(),
  gap_stress_pct: z.number().nonnegative(),
  fractional_shares: z.boolean(),
  fees: z.object({
    per_share: z.number().nonnegative(),
    min_per_order: z.number().nonnegative(),
    max_pct_of_trade: z.number().nonnegative(),
  }),
});

export const ConfigSchema = z.object({
  data_dir: z.string(),
  reports_dir: z.string(),
  user_dir: z.string(),
  mode: z.enum(['offline', 'live']),
  providers: z.object({
    market: z.enum(['fixture', 'alpaca']),
    fundamentals: z.enum(['fixture', 'sec']),
    macro: z.enum(['fixture', 'fred']),
    universe: z.enum(['fixture', 'nasdaqtrader']),
    alpaca_feed: z.enum(['iex', 'sip', 'delayed_sip']),
    sec_requests_per_second: z.number().positive().max(10),
    http_timeout_ms: z.number().int().positive(),
    max_retries: z.number().int().min(0).max(8),
    max_download_bytes: z.number().int().positive(),
  }),
  benchmarks: z.object({
    market: z.string(),
    nasdaq: z.string().nullable(),
    small_cap: z.string().nullable(),
    equal_weight: z.string().nullable(),
    sector_etfs: z.record(z.string(), z.string()),
  }),
  availability: z.object({
    eod_delay_minutes: z.number().int().nonnegative(),
  }),
  universe: z.object({
    exchanges: z.array(z.string()),
    min_price: z.number().nonnegative(),
    min_market_cap: z.number().nonnegative(),
    min_median_dollar_volume_20d: z.number().nonnegative(),
    min_history_sessions: z.number().int().positive(),
    emerging_min_history_sessions: z.number().int().positive(),
    emerging_min_market_cap: z.number().nonnegative(),
    stale_bar_sessions: z.number().int().positive(),
  }),
  screening: z.object({
    top_n_per_slice: z.number().int().positive(),
    sector_top_n: z.number().int().nonnegative(),
    excluded_sample: z.number().int().nonnegative(),
    batch_size: z.number().int().min(5).max(50),
    ai_shortlist_max: z.number().int().positive(),
    rvol_anomaly: z.number().positive(),
    robust_z_anomaly: z.number().positive(),
    min_weight_coverage: z.number().min(0).max(1),
    weights: z.object({
      momentum: z.number().nonnegative(),
      fundamental: z.number().nonnegative(),
      rs_trend: z.number().nonnegative(),
      volume: z.number().nonnegative(),
      valuation: z.number().nonnegative(),
      liquidity_risk: z.number().nonnegative(),
    }),
  }),
  regime: z.object({
    breadth_supportive: z.number().min(0).max(1),
  }),
  strategies: z.object({
    darvas: z.object({
      lookback_high: z.number().int().positive(),
      confirm_sessions: z.number().int().positive(),
      min_duration: z.number().int().positive(),
      max_duration: z.number().int().positive(),
      max_depth: z.number().positive().max(1),
      breakout_buffer_atr: z.number().nonnegative(),
      stop_buffer_atr: z.number().nonnegative(),
      rvol_confirm: z.number().positive(),
      max_extension_atr: z.number().positive(),
    }),
    vcp: z.object({
      swing_right_bars: z.number().int().positive(),
      depth_ratio_max: z.number().positive(),
      atr_ratio_max: z.number().positive(),
      vol_ratio_max: z.number().positive(),
      lookback: z.number().int().positive(),
    }),
    stage: z.object({ sma_weeks: z.number().int().positive(), slope_weeks: z.number().int().positive(), flat_slope: z.number().nonnegative() }),
    pullback: z.object({ atr_tolerance: z.number().nonnegative(), max_depth_pct: z.number().positive() }),
    canslim: z.object({ eps_growth_min: z.number(), revenue_growth_min: z.number() }),
    chandelier_k: z.number().positive(),
    swing_right_bars: z.number().int().positive(),
  }),
  freshness: z.object({ live_quote_max_age_s: z.number().positive() }),
  risk: RiskSchema,
  backtest: z.object({
    initial_cash: z.number().positive(),
    max_positions: z.number().int().positive(),
    slippage_bps: z.number().nonnegative(),
    fee_per_share: z.number().nonnegative(),
    fee_min: z.number().nonnegative(),
    risk_per_trade_pct: z.number().positive(),
  }),
  report: z.object({ max_rows_per_batch_file: z.number().int().positive(), token_budget_per_upload: z.number().int().positive() }),
});

export type Config = z.infer<typeof ConfigSchema>;
export type RiskConfig = z.infer<typeof RiskSchema>;

function deepMerge(a: unknown, b: unknown): unknown {
  if (b === undefined) return a;
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const out: Record<string, unknown> = { ...(a as Record<string, unknown>) };
    for (const [k, v] of Object.entries(b as Record<string, unknown>)) out[k] = deepMerge(out[k], v);
    return out;
  }
  return b;
}

/** Repository root: nearest ancestor containing config/default.json (works from src/ via tsx and from dist/). */
function findRoot(start: string): string {
  let d = start;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(d, 'config', 'default.json'))) return d;
    d = path.dirname(d);
  }
  return path.resolve(start, '../..');
}
export const PROJECT_ROOT = findRoot(path.dirname(fileURLToPath(import.meta.url)));

/**
 * Load config: config/default.json <- config/<profile>.json <- user/config.json (local, gitignored) <- overrides.
 */
export function loadConfig(opts: { profile?: string; root?: string; overrides?: unknown } = {}): Config {
  const root = opts.root ?? PROJECT_ROOT;
  const read = (p: string): unknown => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : undefined);
  let merged = read(path.join(root, 'config', 'default.json'));
  if (!merged) throw new Error(`config/default.json not found under ${root}`);
  if (opts.profile) {
    const prof = read(path.join(root, 'config', `${opts.profile}.json`));
    if (!prof) throw new Error(`Unknown config profile: ${opts.profile}`);
    merged = deepMerge(merged, prof);
  }
  merged = deepMerge(merged, read(path.join(root, 'user', 'config.json')));
  merged = deepMerge(merged, opts.overrides);
  const cfg = ConfigSchema.parse(merged);
  const abs = (p: string) => (path.isAbsolute(p) ? p : path.join(root, p));
  return { ...cfg, data_dir: abs(cfg.data_dir), reports_dir: abs(cfg.reports_dir), user_dir: abs(cfg.user_dir) };
}
