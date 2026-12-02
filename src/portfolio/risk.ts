/**
 * Position sizing and risk math with decimal arithmetic. Long-only, no leverage.
 * Quantity = floor(min(risk budget / risk per share, cash / entry, max notional / entry)), then shrink until every
 * constraint holds with exact fees (min fee makes costs non-linear).
 */
import { Decimal } from 'decimal.js';
import type { RiskConfig } from '../core/config.js';

Decimal.set({ precision: 34, rounding: Decimal.ROUND_HALF_EVEN });

export type D = Decimal;
export const dec = (x: number | string | Decimal): Decimal => new Decimal(x);

export interface FeeSchedule {
  per_share: number;
  min_per_order: number;
  max_pct_of_trade: number;
}

/** Commission for one order: per-share with a minimum, capped at a % of trade value (IBKR-like shape; verify actual schedule). */
export function orderFee(qty: Decimal, price: Decimal, f: FeeSchedule): Decimal {
  if (qty.lte(0)) return dec(0);
  const raw = qty.mul(f.per_share);
  const withMin = Decimal.max(raw, dec(f.min_per_order));
  const cap = qty.mul(price).mul(f.max_pct_of_trade);
  return f.max_pct_of_trade > 0 ? Decimal.min(withMin, Decimal.max(cap, dec(0))) : withMin;
}

export interface SizingInput {
  entry: number;
  stop: number;
  equity: number | null;
  cash: number | null;
  openRiskUsd: number; // existing open risk (positive amounts only)
  sectorExposureUsd?: number; // current exposure in the same sector/theme
  risk: RiskConfig;
}

export interface SizingResult {
  status: 'OK' | 'NO_TRADE' | 'ANALYTIC_ONLY' | 'INVALID';
  reasons: string[];
  quantity: number;
  risk_per_share: string | null;
  risk_budget: string | null;
  total_risk: string | null;
  notional: string | null;
  entry_fee: string | null;
  exit_fee_est: string | null;
  slippage_per_share: string | null;
  gap_stress_loss: string | null;
  binding_constraint: string | null;
}

export function sizePosition(x: SizingInput): SizingResult {
  const base: SizingResult = { status: 'INVALID', reasons: [], quantity: 0, risk_per_share: null, risk_budget: null, total_risk: null, notional: null, entry_fee: null, exit_fee_est: null, slippage_per_share: null, gap_stress_loss: null, binding_constraint: null };
  if (!(x.entry > 0) || !(x.stop > 0)) return { ...base, reasons: ['NON_POSITIVE_PRICE'] };
  const entry = dec(x.entry);
  const stop = dec(x.stop);
  if (entry.lte(stop)) return { ...base, reasons: ['ENTRY_NOT_ABOVE_STOP'] };
  const slip = entry.mul(x.risk.slippage_bps).div(10000);
  if (x.equity === null || x.cash === null) {
    const rps = entry.minus(stop).plus(slip.mul(2));
    return { ...base, status: 'ANALYTIC_ONLY', reasons: ['ACCOUNT_EQUITY_OR_CASH_NOT_SET: levels only, no quantity'], risk_per_share: rps.toFixed(4), slippage_per_share: slip.toFixed(4) };
  }
  const equity = dec(x.equity);
  const cash = dec(x.cash);
  const budget = equity.mul(x.risk.risk_per_trade_pct);
  const openCap = equity.mul(x.risk.portfolio_open_risk_cap_pct).minus(Decimal.max(dec(x.openRiskUsd), dec(0)));
  const effBudget = Decimal.min(budget, openCap);
  const maxNotional = equity.mul(x.risk.max_position_notional_pct);
  const sectorRoom = x.sectorExposureUsd !== undefined ? equity.mul(x.risk.sector_theme_cap_pct).minus(x.sectorExposureUsd) : maxNotional;
  const reasons: string[] = [];
  if (effBudget.lte(0)) return { ...base, status: 'NO_TRADE', reasons: ['PORTFOLIO_OPEN_RISK_CAP_REACHED'], risk_budget: effBudget.toFixed(2) };
  // per-share risk before fees: entry - stop + adverse slippage on entry and exit
  const rpsNoFee = entry.minus(stop).plus(slip.mul(2));
  const candidates: [string, Decimal][] = [
    ['risk_budget', effBudget.div(rpsNoFee)],
    ['cash', cash.div(entry.plus(slip))],
    ['max_position_notional', maxNotional.div(entry)],
    ['sector_theme_cap', Decimal.max(sectorRoom, dec(0)).div(entry)],
  ];
  candidates.sort((a, b) => a[1].comparedTo(b[1]));
  const [binding, raw] = candidates[0]!;
  let q = x.risk.fractional_shares ? raw.toDecimalPlaces(4, Decimal.ROUND_DOWN) : raw.floor();
  const step = x.risk.fractional_shares ? dec('0.0001') : dec(1);
  const check = (qty: Decimal) => {
    const fIn = orderFee(qty, entry, x.risk.fees);
    const fOut = orderFee(qty, stop, x.risk.fees);
    const totalRisk = qty.mul(rpsNoFee).plus(fIn).plus(fOut);
    const cost = qty.mul(entry.plus(slip)).plus(fIn);
    const ok = totalRisk.lte(effBudget) && cost.lte(cash) && qty.mul(entry).lte(maxNotional) && qty.mul(entry).lte(Decimal.max(sectorRoom, dec(0)));
    return { ok, fIn, fOut, totalRisk };
  };
  let guard = 0;
  while (q.gt(0) && !check(q).ok && guard++ < 1_000_000) q = q.minus(step);
  if (q.lte(0)) return { ...base, status: 'NO_TRADE', reasons: ['QUANTITY_ZERO_AFTER_FEES_AND_LIMITS'], risk_budget: effBudget.toFixed(2), risk_per_share: rpsNoFee.toFixed(4), binding_constraint: binding };
  const c = check(q);
  const notional = q.mul(entry);
  if (notional.lt(x.risk.min_order_notional)) reasons.push('BELOW_MIN_ORDER_NOTIONAL');
  const gapStress = q.mul(entry.minus(stop.mul(1 - x.risk.gap_stress_pct))).plus(c.fIn).plus(c.fOut);
  return {
    status: reasons.length ? 'NO_TRADE' : 'OK',
    reasons,
    quantity: q.toNumber(),
    risk_per_share: rpsNoFee.toFixed(4),
    risk_budget: effBudget.toFixed(2),
    total_risk: c.totalRisk.toFixed(2),
    notional: notional.toFixed(2),
    entry_fee: c.fIn.toFixed(2),
    exit_fee_est: c.fOut.toFixed(2),
    slippage_per_share: slip.toFixed(4),
    gap_stress_loss: gapStress.toFixed(2),
    binding_constraint: binding,
  };
}

/** Long stop proposal: never lower than the confirmed stop; invalid if at/above market. */
export function proposeLongStop(confirmed: number | null, candidate: number | null, market: number | null): { proposed: number | null; action: 'RAISE_STOP' | 'HOLD' | 'CHECK_BROKER' | 'EXIT_REVIEW'; reason: string } {
  if (market === null || !Number.isFinite(market)) return { proposed: confirmed, action: 'CHECK_BROKER', reason: 'NO_FRESH_PRICE' };
  if (confirmed === null) return { proposed: candidate !== null && candidate < market ? candidate : null, action: 'CHECK_BROKER', reason: 'NO_CONFIRMED_BROKER_STOP' };
  if (market <= confirmed) return { proposed: confirmed, action: 'EXIT_REVIEW', reason: 'PRICE_AT_OR_BELOW_CONFIRMED_STOP: check broker fills' };
  if (candidate === null || !Number.isFinite(candidate)) return { proposed: confirmed, action: 'HOLD', reason: 'NO_VALID_CANDIDATE' };
  if (candidate >= market) return { proposed: confirmed, action: 'CHECK_BROKER', reason: 'CANDIDATE_AT_OR_ABOVE_MARKET: would be marketable, not a new stop' };
  const proposed = Math.max(confirmed, candidate);
  return proposed > confirmed ? { proposed, action: 'RAISE_STOP', reason: 'CANDIDATE_ABOVE_CONFIRMED' } : { proposed: confirmed, action: 'HOLD', reason: 'CANDIDATE_NOT_HIGHER' };
}
