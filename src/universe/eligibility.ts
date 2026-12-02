import { sessionsBetween } from '../core/calendar.js';
import type { Config } from '../core/config.js';
import { isNum } from '../core/math.js';
import type { InstrumentType } from '../core/types.js';

export type Branch = 'MAIN' | 'EMERGING' | 'MISSING_DATA' | 'YOUNG' | 'BENCHMARK' | 'EXCLUDED';

export interface EligibilityInput {
  type: InstrumentType;
  exchange: string;
  inactive_date: string | null;
  last_bar_date: string | null;
  history_sessions: number;
  last_close_raw: number | null;
  median_dollar_vol_20: number | null;
  market_cap: number | null;
  is_benchmark: boolean;
}

export interface Eligibility {
  branch: Branch;
  reasons: string[]; // all failing reasons (first = primary)
  flags: string[];
}

const NON_COMMON: Partial<Record<InstrumentType, string>> = {
  PREFERRED: 'TYPE_PREFERRED',
  WARRANT: 'TYPE_WARRANT',
  UNIT: 'TYPE_UNIT',
  RIGHT: 'TYPE_RIGHT',
  FUND: 'TYPE_FUND',
  SPAC: 'TYPE_SPAC_SHELL',
  OTHER: 'TYPE_UNCLASSIFIED',
};

/**
 * Deterministic eligibility. Thresholds are configurable hypotheses. Every instrument gets a branch and reasons;
 * nothing is silently dropped. Young/illiquid names go to research branches, never to automatic entries.
 */
export function eligibility(x: EligibilityInput, asOf: string, u: Config['universe']): Eligibility {
  const reasons: string[] = [];
  const flags: string[] = [];
  if (x.type === 'ADR') flags.push('ADR_FOREIGN');
  if (x.type === 'REIT') flags.push('REIT');
  if (x.is_benchmark || x.type === 'ETF') return { branch: 'BENCHMARK', reasons: ['ETF_BENCHMARK_ONLY'], flags };
  if (NON_COMMON[x.type]) return { branch: 'EXCLUDED', reasons: [NON_COMMON[x.type]!], flags };
  if (!u.exchanges.includes(x.exchange)) return { branch: 'EXCLUDED', reasons: [`EXCHANGE_${x.exchange}_NOT_ENABLED`], flags };
  if (x.inactive_date && x.inactive_date < asOf) return { branch: 'EXCLUDED', reasons: ['DELISTED_INACTIVE'], flags };
  if (!x.last_bar_date) return { branch: 'EXCLUDED', reasons: ['NO_PRICE_DATA'], flags };
  const lag = sessionsBetween(x.last_bar_date, asOf).length - 1;
  if (lag > u.stale_bar_sessions) return { branch: 'EXCLUDED', reasons: [`STALE_PRICE_${lag}_SESSIONS`], flags };
  if (!isNum(x.last_close_raw) || x.last_close_raw < u.min_price) reasons.push('PRICE_BELOW_MIN');
  if (!isNum(x.median_dollar_vol_20)) reasons.push('LIQUIDITY_UNKNOWN');
  else if (x.median_dollar_vol_20 < u.min_median_dollar_volume_20d) reasons.push('LIQUIDITY_BELOW_MIN');
  const young = x.history_sessions < u.min_history_sessions;
  if (x.history_sessions < u.emerging_min_history_sessions) reasons.push('HISTORY_TOO_SHORT');
  if (x.market_cap === null) flags.push('MARKET_CAP_MISSING');
  else if (x.market_cap < (young ? u.emerging_min_market_cap : u.min_market_cap)) reasons.push('MARKET_CAP_BELOW_MIN');
  if (reasons.includes('PRICE_BELOW_MIN') || reasons.includes('LIQUIDITY_BELOW_MIN') || reasons.includes('MARKET_CAP_BELOW_MIN'))
    return { branch: 'EXCLUDED', reasons, flags };
  if (reasons.includes('HISTORY_TOO_SHORT')) return { branch: 'YOUNG', reasons, flags };
  if (young) return { branch: 'EMERGING', reasons: ['HISTORY_BELOW_MAIN_MIN'], flags };
  if (x.market_cap === null || reasons.includes('LIQUIDITY_UNKNOWN')) return { branch: 'MISSING_DATA', reasons: reasons.length ? reasons : ['MARKET_CAP_MISSING'], flags };
  return { branch: 'MAIN', reasons: [], flags };
}
