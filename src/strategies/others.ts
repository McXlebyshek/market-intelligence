/** Independent research formalizations. Parameters in config; numbers are hypotheses, not original methodologies. */
import { aggregate } from '../normalization/prices.js';
import { atrSeries, maxOf, rvol, sma } from '../analytics/indicators.js';
import { isNum, mean } from '../core/math.js';
import type { Bar } from '../core/types.js';
import { baseResult, r4, type SetupResult, type StrategyInput } from './types.js';

function lastAtr(bars: Bar[]): number | null {
  const a = atrSeries(bars, 14);
  return a[a.length - 1] ?? null;
}

export function evaluateMomentum(inp: StrategyInput): SetupResult {
  const res = baseResult('momentum', 'momentum-1.0', inp);
  const p = inp.price;
  const checks = { rs63: p.rs_63, rs126: p.rs_126, rs252: p.rs_252, ret_12_1: p.ret_12_1 };
  res.evidence = { ...checks, rs_percentile: inp.rsPercentile };
  for (const [k, v] of Object.entries(checks)) if (!isNum(v)) res.missing.push(k);
  if (res.missing.length >= 3) {
    res.status = 'INSUFFICIENT_DATA';
    return res;
  }
  const conds = [p.rs_63, p.rs_126, p.rs_252, p.ret_12_1].map((x) => isNum(x) && x > 0);
  res.conditions_met = conds.filter(Boolean).length;
  res.conditions_total = 4;
  const top = isNum(inp.rsPercentile) && inp.rsPercentile >= 0.9;
  if (res.conditions_met === 4 && top) {
    res.status = 'READY';
    res.reason_codes.push('TOP_DECILE_RS_ALL_HORIZONS');
  } else if (res.conditions_met >= 3) {
    res.status = 'FORMING';
    res.reason_codes.push('POSITIVE_RS_MOST_HORIZONS');
  } else {
    res.status = 'WAIT';
    res.reason_codes.push('MOMENTUM_NOT_ESTABLISHED');
  }
  res.trigger_rule = 'cross-sectional ranking; monthly rebalance in backtest baseline (no intraday trigger)';
  const atr = lastAtr(inp.adj);
  if (isNum(atr)) {
    const c = inp.adj[inp.adj.length - 1]!.close;
    res.initial_stop_candidates.push({ method: 'atr_3x', price: r4(c - 3 * atr)!, note: 'close - 3 ATR (reference only)' });
  }
  if ((p.extension_sma50_atr ?? 0) > 4) res.risk_flags.push('EXTENDED_FROM_SMA50');
  return res;
}

export function evaluate52wHigh(inp: StrategyInput): SetupResult {
  const res = baseResult('high52w', 'high52w-1.0', inp);
  const bars = inp.adj;
  const i = bars.length - 1;
  res.conditions_total = 2;
  if (bars.length < 253) {
    res.status = 'INSUFFICIENT_DATA';
    res.missing.push(`252 prior sessions required, have ${Math.max(0, bars.length - 1)}`);
    res.reason_codes.push('SHORT_HISTORY_BRANCH');
    return res;
  }
  const priorHigh = maxOf(bars.map((b) => b.high), i - 252, i - 1)!; // excludes today
  const c = bars[i]!.close;
  const atr = lastAtr(bars);
  res.resistance = r4(priorHigh);
  res.trigger = r4(priorHigh);
  res.trigger_rule = 'daily close > highest high of the prior 252 sessions (today excluded)';
  res.evidence = { prior_252_high: r4(priorHigh), close: r4(c), distance: r4(c / priorHigh - 1), rvol20: r4(rvol(bars.map((b) => b.volume))) };
  if (c > priorHigh) {
    res.status = 'TRIGGERED';
    res.reason_codes.push('NEW_252D_CLOSING_BREAKOUT');
    res.conditions_met = 2;
  } else if (c / priorHigh - 1 > -0.05) {
    res.status = 'READY';
    res.reason_codes.push('WITHIN_5PCT_OF_252D_HIGH');
    res.conditions_met = 1;
  } else {
    res.status = 'WAIT';
    res.conditions_met = 0;
  }
  if (isNum(atr)) res.initial_stop_candidates.push({ method: 'trigger_minus_2atr', price: r4(priorHigh - 2 * atr)!, note: 'prior high - 2 ATR' });
  return res;
}

export function evaluateRelativeStrength(inp: StrategyInput, sectorRs126: number | null): SetupResult {
  const res = baseResult('relative_strength', 'rs-1.0', inp);
  const p = inp.price;
  res.evidence = { rs_21: p.rs_21, rs_63: p.rs_63, rs_126: p.rs_126, rs_252: p.rs_252, rs_vs_sector_126: sectorRs126, rs_accel_21: p.rs_accel_21, rs_percentile: inp.rsPercentile, median_dollar_vol_20: p.median_dollar_vol_20 };
  if (!isNum(p.rs_63)) {
    res.status = 'INSUFFICIENT_DATA';
    res.missing.push('rs_63');
    return res;
  }
  const conds = [p.rs_21, p.rs_63, p.rs_126, p.rs_252, sectorRs126, p.rs_accel_21].map((x) => isNum(x) && x > 0);
  res.conditions_met = conds.filter(Boolean).length;
  res.conditions_total = 6;
  res.status = res.conditions_met >= 5 ? 'READY' : res.conditions_met >= 3 ? 'FORMING' : 'WAIT';
  res.reason_codes.push(`RS_POSITIVE_${res.conditions_met}_OF_6`);
  res.trigger_rule = 'context module (not RSI); combine with a price trigger from another module';
  if (sectorRs126 === null) res.missing.push('sector proxy RS');
  return res;
}

/** Swing pivots confirmed only after `right` bars; returns index and the session when it became known. */
export function swings(bars: Bar[], right: number, left = right): { highs: { idx: number; price: number; known_idx: number }[]; lows: { idx: number; price: number; known_idx: number }[] } {
  const highs: { idx: number; price: number; known_idx: number }[] = [];
  const lows: { idx: number; price: number; known_idx: number }[] = [];
  for (let i = left; i < bars.length - right; i++) {
    let isH = true;
    let isL = true;
    for (let k = i - left; k <= i + right; k++) {
      if (k === i) continue;
      if (bars[k]!.high >= bars[i]!.high) isH = false;
      if (bars[k]!.low <= bars[i]!.low) isL = false;
    }
    if (isH) highs.push({ idx: i, price: bars[i]!.high, known_idx: i + right });
    if (isL) lows.push({ idx: i, price: bars[i]!.low, known_idx: i + right });
  }
  return { highs, lows };
}

export function evaluateVcp(inp: StrategyInput): SetupResult {
  const p = inp.cfg.vcp;
  const res = baseResult('vcp_proxy', 'vcp-1.0', inp);
  const bars = inp.adj;
  res.conditions_total = 4;
  if (bars.length < Math.max(p.lookback, 80)) {
    res.status = 'INSUFFICIENT_DATA';
    res.missing.push(`>= ${Math.max(p.lookback, 80)} sessions`);
    return res;
  }
  const win = bars.slice(bars.length - p.lookback);
  const sw = swings(win, p.swing_right_bars);
  // contractions: each swing high followed by the lowest confirmed swing low before the next swing high
  const contractions: { high: number; low: number; depth: number; hi_idx: number }[] = [];
  for (let k = 0; k < sw.highs.length; k++) {
    const h = sw.highs[k]!;
    const nextH = sw.highs[k + 1]?.idx ?? win.length;
    const lowsBetween = sw.lows.filter((l) => l.idx > h.idx && l.idx < nextH);
    if (!lowsBetween.length) continue;
    const low = Math.min(...lowsBetween.map((l) => l.price));
    contractions.push({ high: h.price, low, depth: (h.price - low) / h.price, hi_idx: h.idx });
  }
  const recent = contractions.slice(-3);
  let decreasing = recent.length >= 2;
  for (let k = 1; k < recent.length; k++) if (!(recent[k]!.depth <= recent[k - 1]!.depth * p.depth_ratio_max)) decreasing = false;
  const atrRatio = inp.price.compression_atr_20_60;
  const vols = bars.map((b) => b.volume);
  const v5 = mean(vols.slice(-5));
  const v20 = mean(vols.slice(-20));
  const volRatio = isNum(v5) && isNum(v20) && v20 > 0 ? v5 / v20 : null;
  const pivot = sw.highs.length ? sw.highs[sw.highs.length - 1]!.price : null;
  const c = bars[bars.length - 1]!.close;
  const conds = {
    decreasing_contractions: decreasing,
    atr_compression: isNum(atrRatio) && atrRatio < p.atr_ratio_max,
    volume_dry_up: isNum(volRatio) && volRatio < p.vol_ratio_max,
    uptrend_context: inp.price.above_sma200 === true,
  };
  res.evidence = {
    contraction_depths: recent.map((x) => r4(x.depth)).join(' > '),
    atr_ratio_20_60: r4(atrRatio),
    vol5_vol20: r4(volRatio),
    pivot: r4(pivot),
    ...conds,
  };
  res.conditions_met = Object.values(conds).filter(Boolean).length;
  if (pivot === null || recent.length < 2) {
    res.status = 'WAIT';
    res.reason_codes.push('NO_CONFIRMED_CONTRACTIONS');
    return res;
  }
  const atr = lastAtr(bars);
  res.resistance = r4(pivot);
  res.support = r4(recent[recent.length - 1]!.low);
  res.trigger = r4(pivot);
  res.trigger_rule = 'close above last confirmed swing-high pivot with RVOL20 >= 1.5 (swings known only after N right bars)';
  res.invalidation = `close < last contraction low ${r4(recent[recent.length - 1]!.low)}`;
  if (isNum(atr)) res.initial_stop_candidates.push({ method: 'last_contraction_low', price: r4(recent[recent.length - 1]!.low - 0.1 * atr)!, note: 'last swing low - 0.1 ATR' });
  const rv = rvol(vols);
  if (c > pivot && res.conditions_met >= 3) {
    res.status = 'TRIGGERED';
    res.reason_codes.push(isNum(rv) && rv >= 1.5 ? 'PIVOT_BREAKOUT_VOLUME' : 'PIVOT_BREAKOUT_PRICE_ONLY');
  } else if (res.conditions_met >= 3 && c >= pivot * 0.95) {
    res.status = 'READY';
    res.reason_codes.push('CONTRACTION_NEAR_PIVOT');
  } else if (res.conditions_met >= 2) {
    res.status = 'FORMING';
    res.reason_codes.push('PARTIAL_CONTRACTION_PATTERN');
  } else res.status = 'WAIT';
  return res;
}

export function evaluateStage(inp: StrategyInput): SetupResult {
  const p = inp.cfg.stage;
  const res = baseResult('stage_proxy', 'stage-1.0', inp);
  const weeks = aggregate(inp.adj, 'W');
  // Exclude a possibly incomplete last week? Daily EOD data: the last week is complete only on its last session.
  const closes = weeks.map((w) => w.close);
  if (weeks.length < p.sma_weeks + p.slope_weeks + 26) {
    res.status = 'INSUFFICIENT_DATA';
    res.missing.push(`${p.sma_weeks + p.slope_weeks + 26} weeks required`);
    return res;
  }
  const s = sma(closes, p.sma_weeks);
  const i = closes.length - 1;
  const slope = s[i]! / s[i - p.slope_weeks]! - 1;
  const c = closes[i]!;
  const prior26 = closes[i - 26]! > 0 ? s[i - p.slope_weeks]! / closes[i - 26]! - 1 : 0;
  let stage: string;
  if (c > s[i]! && slope > p.flat_slope) stage = 'STAGE_2';
  else if (c < s[i]! && slope < -p.flat_slope) stage = 'STAGE_4';
  else if (Math.abs(slope) <= p.flat_slope) stage = prior26 > 0.1 ? 'STAGE_3' : prior26 < -0.1 ? 'STAGE_1' : 'MIXED';
  else stage = 'MIXED';
  res.evidence = { stage, weekly_close: r4(c), sma30w: r4(s[i]), sma30w_slope_4w: r4(slope), week_label: weeks[i]!.period };
  res.reason_codes.push(stage);
  res.status = stage === 'STAGE_2' ? 'READY' : stage === 'STAGE_4' ? 'INVALID' : 'WAIT';
  if (stage === 'STAGE_4') res.risk_flags.push('STAGE_4_DO_NOT_BUY_AUTOMATICALLY');
  res.support = r4(s[i]);
  res.trigger_rule = 'context: Stage 2 = weekly close above rising 30W SMA; combine with breakout module';
  return res;
}

export function evaluateCanSlim(inp: StrategyInput): SetupResult {
  const p = inp.cfg.canslim;
  const res = baseResult('canslim_proxy', 'canslim-1.0', inp);
  const f = inp.fund;
  const letters: Record<string, boolean | null> = {};
  letters.C = f ? (isNum(f.eps_yoy) ? f.eps_yoy >= p.eps_growth_min : f.eps_transition === 'TO_PROFIT' ? true : null) : null;
  if (f && isNum(f.revenue_yoy)) res.evidence.revenue_yoy = r4(f.revenue_yoy);
  const ae = inp.annualEps.slice(-4);
  letters.A = ae.length >= 3 ? ae.every((x, k) => k === 0 || x.eps > ae[k - 1]!.eps) : null;
  letters.N = inp.price.new_52w_high ?? (isNum(inp.price.dist_52w_high) ? inp.price.dist_52w_high > -0.05 : null);
  letters.S = f && isNum(f.dilution_yoy) ? f.dilution_yoy < 0.05 : null;
  letters.L = isNum(inp.rsPercentile) ? inp.rsPercentile >= 0.8 : null;
  letters.I = null; // 13F institutional data not implemented
  letters.M = inp.marketRegime === 'UNKNOWN' ? null : inp.marketRegime === 'SUPPORTIVE';
  for (const [k, v] of Object.entries(letters)) {
    res.evidence[`letter_${k}`] = v;
    if (v === null) res.missing.push(k === 'I' ? 'I: institutional 13F data (not implemented)' : k === 'N' ? 'N: price new-high only; products/management facts need research' : `${k}: data missing`);
  }
  res.risk_flags.push('INCOMPLETE_PROXY');
  const known = Object.values(letters).filter((v) => v !== null);
  res.conditions_total = 7;
  res.conditions_met = known.filter(Boolean).length;
  res.status = known.length < 4 ? 'INSUFFICIENT_DATA' : res.conditions_met >= 5 ? 'READY' : res.conditions_met >= 3 ? 'FORMING' : 'WAIT';
  res.reason_codes.push(`LETTERS_MET_${res.conditions_met}_OF_${known.length}_KNOWN`);
  res.trigger_rule = 'context/screen only; price trigger must come from a breakout module';
  return res;
}

/** Earnings-reaction proxy (NOT full PEAD: no PIT consensus). Uses filing dates as conservative event dates. */
export function evaluateEarningsReaction(inp: StrategyInput): SetupResult {
  const res = baseResult('earnings_reaction_proxy', 'ear-1.0', inp);
  const bars = inp.adj;
  res.risk_flags.push('NO_CONSENSUS_SURPRISE_DATA');
  const dates = inp.filingDates.filter((d) => d <= inp.asOf).sort();
  const lastFiling = dates[dates.length - 1];
  if (!lastFiling) {
    res.status = 'INSUFFICIENT_DATA';
    res.missing.push('filing dates');
    return res;
  }
  // reaction session = first session after the filing date (the release time is unknown -> conservative)
  const idx = bars.findIndex((b) => b.date > lastFiling);
  if (idx < 21 || idx >= bars.length) {
    res.status = 'INSUFFICIENT_DATA';
    res.missing.push('price history around last filing');
    return res;
  }
  const reaction = bars[idx]!.close / bars[idx - 1]!.close - 1;
  const rv = rvol(bars.map((b) => b.volume), 20, idx);
  const since = bars[bars.length - 1]!.close / bars[idx]!.close - 1;
  const sessionsSince = bars.length - 1 - idx;
  res.evidence = { event_proxy_date: lastFiling, reaction_session: bars[idx]!.date, reaction_return: r4(reaction), reaction_rvol20: r4(rv), return_since_reaction: r4(since), sessions_since: sessionsSince };
  const positive = reaction > 0.03 && isNum(rv) && rv >= 1.5;
  res.conditions_total = 3;
  res.conditions_met = [reaction > 0.03, isNum(rv) && rv >= 1.5, since >= 0].filter(Boolean).length;
  if (sessionsSince > 60) {
    res.status = 'WAIT';
    res.reason_codes.push('EVENT_TOO_OLD');
  } else if (positive && since >= 0) {
    res.status = 'READY';
    res.reason_codes.push('POSITIVE_REACTION_HOLDING');
    res.support = r4(bars[idx]!.low);
    res.invalidation = `close below reaction-day low ${r4(bars[idx]!.low)}`;
  } else if (reaction < -0.03 && isNum(rv) && rv >= 1.5) {
    res.status = 'INVALID';
    res.reason_codes.push('NEGATIVE_REACTION');
    res.risk_flags.push('NEGATIVE_EARNINGS_REACTION');
  } else res.status = 'WAIT';
  return res;
}

export function evaluatePullback(inp: StrategyInput): SetupResult {
  const p = inp.cfg.pullback;
  const res = baseResult('pullback', 'pullback-1.0', inp);
  const bars = inp.adj;
  const f = inp.price;
  if (bars.length < 210 || !isNum(f.sma20) || !isNum(f.sma50) || !isNum(f.sma200) || !isNum(f.atr14)) {
    res.status = 'INSUFFICIENT_DATA';
    res.missing.push('SMA20/50/200 + ATR14');
    return res;
  }
  const i = bars.length - 1;
  const c = bars[i]!.close;
  const hi20 = maxOf(bars.map((b) => b.high), i - 19, i)!;
  const depth = 1 - c / hi20;
  const vols = bars.map((b) => b.volume);
  const v5 = mean(vols.slice(-6, -1))!;
  const v20 = mean(vols.slice(-21, -1))!;
  const nearMa = Math.abs(bars[i]!.low - f.sma20) <= p.atr_tolerance * f.atr14 || Math.abs(bars[i]!.low - f.sma50) <= p.atr_tolerance * f.atr14 || (c < f.sma20 && c > f.sma50);
  const conds = {
    trend: f.sma50 > f.sma200,
    rs_positive: (f.rs_63 ?? -1) > 0,
    pulled_back: depth >= 0.03 && depth <= p.max_depth_pct,
    near_support: nearMa,
    volume_contracting: v5 < v20,
  };
  const reversal = c > bars[i - 1]!.high;
  res.evidence = { ...conds, depth_from_20d_high: r4(depth), reversal_close_above_prior_high: reversal, sma20: r4(f.sma20), sma50: r4(f.sma50) };
  res.conditions_total = 5;
  res.conditions_met = Object.values(conds).filter(Boolean).length;
  res.support = r4(Math.min(f.sma50, bars[i]!.low));
  res.trigger = r4(bars[i]!.high);
  res.trigger_rule = 'close above prior session high after a contained pullback to SMA20/50';
  res.initial_stop_candidates.push({ method: 'below_sma50_or_low', price: r4(Math.min(f.sma50, Math.min(...bars.slice(-5).map((b) => b.low))) - 0.1 * f.atr14)!, note: 'min(SMA50, 5d low) - 0.1 ATR' });
  res.invalidation = `close < SMA50 ${r4(f.sma50)} or depth > ${p.max_depth_pct}`;
  if (!conds.trend || depth > p.max_depth_pct) {
    res.status = 'INVALID';
    res.reason_codes.push(!conds.trend ? 'TREND_BROKEN' : 'PULLBACK_TOO_DEEP');
  } else if (res.conditions_met === 5 && reversal) {
    res.status = 'TRIGGERED';
    res.reason_codes.push('REVERSAL_CONFIRMED');
  } else if (res.conditions_met >= 4) {
    res.status = 'READY';
    res.reason_codes.push('PULLBACK_IN_PROGRESS');
  } else res.status = 'WAIT';
  return res;
}
