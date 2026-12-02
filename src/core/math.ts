/** Numeric helpers. All functions return null instead of NaN/Infinity. */

export function isNum(x: unknown): x is number {
  return typeof x === 'number' && Number.isFinite(x);
}

export function finiteOrNull(x: number | null | undefined): number | null {
  return isNum(x) ? x : null;
}

export function mean(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

export function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Sample standard deviation (n-1). */
export function stdev(xs: readonly number[]): number | null {
  if (xs.length < 2) return null;
  const m = mean(xs)!;
  let s = 0;
  for (const x of xs) s += (x - m) ** 2;
  return Math.sqrt(s / (xs.length - 1));
}

export function mad(xs: readonly number[]): number | null {
  const m = median(xs);
  if (m === null) return null;
  return median(xs.map((x) => Math.abs(x - m)));
}

/** Linear-interpolated quantile, q in [0,1]. */
export function quantile(xs: readonly number[], q: number): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}

/**
 * Percentile ranks in [0,1] using average rank for ties: (avgRank-1)/(n-1); a single value gets 0.5.
 * Null inputs stay null. `higherIsBetter=false` reverses the order.
 */
export function percentileRanks(values: readonly (number | null)[], higherIsBetter = true): (number | null)[] {
  const idx: number[] = [];
  values.forEach((v, i) => {
    if (isNum(v)) idx.push(i);
  });
  const out: (number | null)[] = values.map(() => null);
  const n = idx.length;
  if (n === 0) return out;
  if (n === 1) {
    out[idx[0]!] = 0.5;
    return out;
  }
  const sign = higherIsBetter ? 1 : -1;
  idx.sort((a, b) => sign * (values[a]! - values[b]!));
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && values[idx[j + 1]!] === values[idx[i]!]) j++;
    const avgRank = (i + j) / 2; // zero-based
    for (let k = i; k <= j; k++) out[idx[k]!] = avgRank / (n - 1);
    i = j + 1;
  }
  return out;
}

/** Percentile of x within a reference sample (fraction of sample <= x, ties counted half). */
export function percentileOf(sample: readonly number[], x: number): number | null {
  if (sample.length === 0) return null;
  let below = 0;
  let equal = 0;
  for (const v of sample) {
    if (v < x) below++;
    else if (v === x) equal++;
  }
  return (below + 0.5 * equal) / sample.length;
}

export function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

export function round(x: number | null, digits = 6): number | null {
  if (!isNum(x)) return null;
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

/** Deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gaussian(r: () => number): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = r();
  while (v === 0) v = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Pearson correlation on paired finite values; null if fewer than minObs pairs. */
export function correlation(a: readonly (number | null)[], b: readonly (number | null)[], minObs = 20): number | null {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (isNum(a[i]) && isNum(b[i])) {
      xs.push(a[i]!);
      ys.push(b[i]!);
    }
  }
  if (xs.length < minObs) return null;
  const mx = mean(xs)!;
  const my = mean(ys)!;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < xs.length; i++) {
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    sxx += (xs[i]! - mx) ** 2;
    syy += (ys[i]! - my) ** 2;
  }
  if (sxx === 0 || syy === 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}
