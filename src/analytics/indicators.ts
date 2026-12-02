/**
 * Price/volume feature primitives (feature dictionary v1). Windows are completed sessions.
 * Series functions return arrays aligned to input with null where undefined (warmup / invalid).
 */
import { isNum, mad, median, stdev } from '../core/math.js';
import type { Bar } from '../core/types.js';

export const FEATURE_VERSION = 'fv1';

export function sma(xs: readonly number[], n: number): (number | null)[] {
  const out: (number | null)[] = new Array(xs.length).fill(null);
  let s = 0;
  for (let i = 0; i < xs.length; i++) {
    s += xs[i]!;
    if (i >= n) s -= xs[i - n]!;
    if (i >= n - 1) out[i] = s / n;
  }
  return out;
}

/** P[t]/P[t-n]-1 at the last index (or at index i). */
export function ret(xs: readonly number[], n: number, i = xs.length - 1): number | null {
  if (i - n < 0 || i >= xs.length) return null;
  const a = xs[i - n]!;
  const b = xs[i]!;
  return a > 0 ? b / a - 1 : null;
}

/** Relative strength vs benchmark over identical dates: (1+Rs)/(1+Rb)-1. Not RSI. */
export function relStrength(rs: number | null, rb: number | null): number | null {
  if (!isNum(rs) || !isNum(rb) || 1 + rb <= 0) return null;
  return (1 + rs) / (1 + rb) - 1;
}

export function trueRange(bars: readonly Bar[]): (number | null)[] {
  return bars.map((b, i) => {
    if (i === 0) return b.high - b.low;
    const pc = bars[i - 1]!.close;
    return Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
  });
}

/** Wilder ATR: initial SMA of first n TR values (from index 1), then ATR = (prev*(n-1)+TR)/n. */
export function atrSeries(bars: readonly Bar[], n = 14): (number | null)[] {
  const tr = trueRange(bars);
  const out: (number | null)[] = new Array(bars.length).fill(null);
  if (bars.length <= n) return out;
  let s = 0;
  for (let i = 1; i <= n; i++) s += tr[i]!;
  let atr = s / n;
  out[n] = atr;
  for (let i = n + 1; i < bars.length; i++) {
    atr = (atr * (n - 1) + tr[i]!) / n;
    out[i] = atr;
  }
  return out;
}

/** RVOL: V[t] / mean(V[t-n..t-1]). */
export function rvol(vol: readonly number[], n = 20, i = vol.length - 1): number | null {
  if (i - n < 0) return null;
  let s = 0;
  for (let k = i - n; k < i; k++) s += vol[k]!;
  const m = s / n;
  return m > 0 ? vol[i]! / m : null;
}

/** Robust z-score of log volume vs the preceding n observations; MAD=0 -> null. */
export function volumeRobustZ(vol: readonly number[], n = 60, i = vol.length - 1): number | null {
  if (i - n < 0 || vol[i]! <= 0) return null;
  const hist: number[] = [];
  for (let k = i - n; k < i; k++) if (vol[k]! > 0) hist.push(Math.log(vol[k]!));
  if (hist.length < n * 0.8) return null;
  const med = median(hist)!;
  const m = mad(hist)!;
  if (m === 0) return null;
  return (Math.log(vol[i]!) - med) / (1.4826 * m);
}

export function medianDollarVolume(closes: readonly number[], vols: readonly number[], n = 20, i = closes.length - 1): number | null {
  if (i - n + 1 < 0) return null;
  const dv: number[] = [];
  for (let k = i - n + 1; k <= i; k++) dv.push(closes[k]! * vols[k]!);
  return median(dv);
}

/** Annualized realized vol of daily log returns over n returns (sample std * sqrt(252)). */
export function realizedVol(closes: readonly number[], n: number, i = closes.length - 1): number | null {
  if (i - n < 0) return null;
  const lr: number[] = [];
  for (let k = i - n + 1; k <= i; k++) lr.push(Math.log(closes[k]! / closes[k - 1]!));
  const s = stdev(lr);
  return s === null ? null : s * Math.sqrt(252);
}

export function drawdownSeries(xs: readonly number[]): number[] {
  let peak = -Infinity;
  return xs.map((x) => {
    peak = Math.max(peak, x);
    return x / peak - 1;
  });
}

export function maxDrawdown(xs: readonly number[]): number | null {
  if (xs.length < 2) return null;
  return Math.min(...drawdownSeries(xs));
}

export function maxOf(xs: readonly number[], from: number, to: number): number | null {
  if (from < 0 || to < from) return null;
  let m = -Infinity;
  for (let k = from; k <= to; k++) m = Math.max(m, xs[k]!);
  return Number.isFinite(m) ? m : null;
}

export function minOf(xs: readonly number[], from: number, to: number): number | null {
  if (from < 0 || to < from) return null;
  let m = Infinity;
  for (let k = from; k <= to; k++) m = Math.min(m, xs[k]!);
  return Number.isFinite(m) ? m : null;
}

export interface PriceFeatures {
  last_close_adj: number | null;
  ret_5: number | null;
  ret_21: number | null;
  ret_63: number | null;
  ret_126: number | null;
  ret_252: number | null;
  ret_12_1: number | null;
  rs_21: number | null;
  rs_63: number | null;
  rs_126: number | null;
  rs_252: number | null;
  rs_accel_21: number | null;
  sma20: number | null;
  sma50: number | null;
  sma150: number | null;
  sma200: number | null;
  sma200_slope_20: number | null;
  above_sma50: boolean | null;
  above_sma200: boolean | null;
  dist_52w_high: number | null;
  dist_prior_252_high: number | null;
  dist_52w_low: number | null;
  new_52w_high: boolean | null;
  new_52w_low: boolean | null;
  rvol20: number | null;
  vol_robust_z60: number | null;
  median_dollar_vol_20: number | null;
  atr14: number | null;
  atr_pct: number | null;
  realized_vol_20: number | null;
  realized_vol_63: number | null;
  drawdown_from_peak: number | null;
  max_drawdown_252: number | null;
  gap_last: number | null;
  compression_atr_20_60: number | null;
  range_pct_20: number | null;
  extension_sma50_atr: number | null;
  history_sessions: number;
}

/**
 * Compute features at the last bar of `adj` (adjusted scale). `bench` must be the benchmark adjusted closes aligned
 * by date. Returns use the total-return series when provided (labelled by caller).
 */
export function priceFeatures(adj: readonly Bar[], trOrClose: readonly number[], bench: Map<string, number> | null): PriceFeatures {
  const n = adj.length;
  const closes = adj.map((b) => b.close);
  const vols = adj.map((b) => b.volume);
  const i = n - 1;
  const last = n > 0 ? closes[i]! : null;
  const benchRet = (k: number): number | null => {
    if (!bench || i - k < 0) return null;
    const a = bench.get(adj[i - k]!.date);
    const b = bench.get(adj[i]!.date);
    return isNum(a) && isNum(b) && a > 0 ? b / a - 1 : null;
  };
  const benchRetRange = (from: number, to: number): number | null => {
    if (!bench || from < 0) return null;
    const a = bench.get(adj[from]!.date);
    const b = bench.get(adj[to]!.date);
    return isNum(a) && isNum(b) && a > 0 ? b / a - 1 : null;
  };
  const R = (k: number) => ret(trOrClose, k);
  const s20 = sma(closes, 20)[i] ?? null;
  const s50 = sma(closes, 50)[i] ?? null;
  const s150 = sma(closes, 150)[i] ?? null;
  const s200arr = sma(closes, 200);
  const s200 = s200arr[i] ?? null;
  const s200prev = i >= 20 ? (s200arr[i - 20] ?? null) : null;
  const atrArr = atrSeries(adj, 14);
  const atr = atrArr[i] ?? null;
  const hi252 = n >= 252 ? maxOf(adj.map((b) => b.high), i - 251, i) : null;
  const priorHi = n >= 253 ? maxOf(adj.map((b) => b.high), i - 252, i - 1) : null;
  const lo252 = n >= 252 ? minOf(adj.map((b) => b.low), i - 251, i) : null;
  const priorLo = n >= 253 ? minOf(adj.map((b) => b.low), i - 252, i - 1) : null;
  // momentum acceleration: relative 21d return minus the preceding non-overlapping 21d relative return
  const rsNow = relStrength(R(21), benchRet(21));
  const prevStock = i >= 42 ? trOrClose[i - 21]! / trOrClose[i - 42]! - 1 : null;
  const rsPrev = relStrength(prevStock, benchRetRange(i - 42, i - 21));
  const atr20 = i >= 60 ? avgAtrPct(adj, atrArr, i - 19, i) : null;
  const atr60 = i >= 75 ? avgAtrPct(adj, atrArr, i - 59, i) : null;
  const hi20 = n >= 20 ? maxOf(adj.map((b) => b.high), i - 19, i) : null;
  const lo20 = n >= 20 ? minOf(adj.map((b) => b.low), i - 19, i) : null;
  const dd = n > 0 ? drawdownSeries(trOrClose) : [];
  return {
    last_close_adj: last,
    ret_5: R(5),
    ret_21: R(21),
    ret_63: R(63),
    ret_126: R(126),
    ret_252: R(252),
    ret_12_1: i >= 252 ? trOrClose[i - 21]! / trOrClose[i - 252]! - 1 : null,
    rs_21: relStrength(R(21), benchRet(21)),
    rs_63: relStrength(R(63), benchRet(63)),
    rs_126: relStrength(R(126), benchRet(126)),
    rs_252: relStrength(R(252), benchRet(252)),
    rs_accel_21: isNum(rsNow) && isNum(rsPrev) ? rsNow - rsPrev : null,
    sma20: s20,
    sma50: s50,
    sma150: s150,
    sma200: s200,
    sma200_slope_20: isNum(s200) && isNum(s200prev) && s200prev > 0 ? s200 / s200prev - 1 : null,
    above_sma50: isNum(s50) && last !== null ? last > s50 : null,
    above_sma200: isNum(s200) && last !== null ? last > s200 : null,
    dist_52w_high: isNum(hi252) && last !== null ? last / hi252 - 1 : null,
    dist_prior_252_high: isNum(priorHi) && last !== null ? last / priorHi - 1 : null,
    dist_52w_low: isNum(lo252) && last !== null ? last / lo252 - 1 : null,
    new_52w_high: isNum(priorHi) ? adj[i]!.high > priorHi : null,
    new_52w_low: isNum(priorLo) ? adj[i]!.low < priorLo : null,
    rvol20: rvol(vols, 20),
    vol_robust_z60: volumeRobustZ(vols, 60),
    median_dollar_vol_20: medianDollarVolume(closes, vols, 20),
    atr14: atr,
    atr_pct: isNum(atr) && last ? atr / last : null,
    realized_vol_20: realizedVol(closes, 20),
    realized_vol_63: realizedVol(closes, 63),
    drawdown_from_peak: dd.length ? dd[dd.length - 1]! : null,
    max_drawdown_252: n >= 252 ? maxDrawdown(trOrClose.slice(i - 251)) : null,
    gap_last: n >= 2 ? adj[i]!.open / closes[i - 1]! - 1 : null,
    compression_atr_20_60: isNum(atr20) && isNum(atr60) && atr60 > 0 ? atr20 / atr60 : null,
    range_pct_20: isNum(hi20) && isNum(lo20) ? (hi20 - lo20) / ((hi20 + lo20) / 2) : null,
    extension_sma50_atr: isNum(s50) && isNum(atr) && atr > 0 && last !== null ? (last - s50) / atr : null,
    history_sessions: n,
  };
}

function avgAtrPct(bars: readonly Bar[], atr: readonly (number | null)[], from: number, to: number): number | null {
  let s = 0;
  let c = 0;
  for (let k = from; k <= to; k++) {
    const a = atr[k];
    if (isNum(a)) {
      s += a / bars[k]!.close;
      c++;
    }
  }
  return c === to - from + 1 ? s / c : null;
}

/** Spread in basis points from a quote. */
export function spreadBps(bid: number | null, ask: number | null): number | null {
  if (!isNum(bid) || !isNum(ask) || bid <= 0 || ask < bid) return null;
  const mid = (bid + ask) / 2;
  return ((ask - bid) / mid) * 10000;
}

/** out[k] = max (or min) of xs[k-n..k-1] (prior window, excluding k); null until n prior values exist. O(N) deque. */
export function rollingPriorExtreme(xs: readonly number[], n: number, kind: 'max' | 'min'): (number | null)[] {
  const out: (number | null)[] = new Array(xs.length).fill(null);
  const dq: number[] = [];
  const better = (a: number, b: number) => (kind === 'max' ? a >= b : a <= b);
  for (let k = 0; k < xs.length; k++) {
    if (k >= n) out[k] = xs[dq[0]!]!;
    // add xs[k] to the window used by k+1
    while (dq.length && better(xs[k]!, xs[dq[dq.length - 1]!]!)) dq.pop();
    dq.push(k);
    while (dq[0]! <= k - n) dq.shift();
  }
  return out;
}
