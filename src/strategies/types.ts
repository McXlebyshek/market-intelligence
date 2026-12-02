import type { Config } from '../core/config.js';
import type { Bar } from '../core/types.js';
import type { FundamentalFeatures } from '../analytics/fundamentals.js';
import type { PriceFeatures } from '../analytics/indicators.js';

export type SetupStatus = 'FORMING' | 'READY' | 'TRIGGERED' | 'FAILED' | 'EXTENDED' | 'WAIT' | 'INVALID' | 'INSUFFICIENT_DATA';

export interface StopCandidate {
  method: string;
  price: number; // current raw scale (== adjusted scale as of as_of)
  note: string;
}

export interface SetupResult {
  strategy_id: string;
  version: string;
  symbol: string;
  as_of: string;
  status: SetupStatus;
  support: number | null;
  resistance: number | null;
  trigger: number | null;
  trigger_rule: string | null;
  initial_stop_candidates: StopCandidate[];
  invalidation: string | null;
  evidence: Record<string, number | string | boolean | null>;
  risk_flags: string[];
  missing: string[];
  reason_codes: string[];
  /** Session from which this result could have been known (no look-ahead). */
  available_at: string;
  conditions_met: number | null;
  conditions_total: number | null;
}

export interface StrategyInput {
  symbol: string;
  asOf: string;
  adj: Bar[]; // split-adjusted bars up to and including asOf (current raw scale)
  price: PriceFeatures;
  fund: FundamentalFeatures | null;
  annualEps: { period_end: string; eps: number }[];
  filingDates: string[]; // 10-Q/10-K filed dates (earnings proxy)
  rsPercentile: number | null; // cross-sectional RS rank
  marketRegime: 'SUPPORTIVE' | 'MIXED' | 'WEAK' | 'UNKNOWN';
  cfg: Config['strategies'];
}

export function baseResult(id: string, version: string, inp: StrategyInput): SetupResult {
  return {
    strategy_id: id,
    version,
    symbol: inp.symbol,
    as_of: inp.asOf,
    status: 'WAIT',
    support: null,
    resistance: null,
    trigger: null,
    trigger_rule: null,
    initial_stop_candidates: [],
    invalidation: null,
    evidence: {},
    risk_flags: [],
    missing: [],
    reason_codes: [],
    available_at: inp.asOf,
    conditions_met: null,
    conditions_total: null,
  };
}

export const r4 = (x: number | null | undefined): number | null => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 10000) / 10000 : null);
