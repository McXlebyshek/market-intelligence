/**
 * Deterministic daily replay. Signal on a completed close -> execution at the NEXT session open.
 * Conservative OHLC rules: gap through stop exits at the open; if entry day low touches the stop, the stop is
 * assumed hit (order of intraday high/low unknown). No leverage, long only, fees on both sides, slippage.
 * Limitations: universe is whatever is in the DB (current-universe retrospective unless delisted names are loaded).
 */
import { isNum, mean, stdev } from '../core/math.js';
import type { Config } from '../core/config.js';
import { atrSeries } from '../analytics/indicators.js';
import { dec, orderFee } from '../portfolio/risk.js';
import type { CompanyRow } from '../screening/pipeline.js';
import { runDarvas } from '../strategies/darvas.js';

export interface BtParams {
  from: string;
  to: string;
  initialCash: number;
  maxPositions: number;
  riskPerTrade: number;
  slippageBps: number;
  fees: { per_share: number; min_per_order: number; max_pct_of_trade: number };
  executionDelay: number; // extra sessions after signal (0 = next open)
  maxExtensionAtr: number;
  delistingHaircut: number;
  minPrice: number;
  requireVolume: boolean;
}

export interface Trade {
  symbol: string;
  signal_date: string;
  entry_date: string;
  entry_price: number;
  qty: number;
  initial_stop: number;
  exit_date: string | null;
  exit_price: number | null;
  exit_reason: string | null;
  fees: number;
  dividends: number;
  pnl: number | null;
  r_multiple: number | null;
}

export interface BtResult {
  dates: string[];
  equity: number[];
  exposure: number[];
  trades: Trade[];
  skipped: { symbol: string; date: string; reason: string }[];
  costs: number;
}

interface Series {
  row: CompanyRow;
  idx: Map<string, number>;
  atr: (number | null)[];
  signals: Map<number, { trigger: number; stopAdj: number; volOk: boolean }>; // by bar index of signal close
  trailing: { idx: number; bottom: number }[]; // confirmed box bottoms by confirmation idx
}

export function prepare(rows: CompanyRow[], cfg: Config): Series[] {
  const out: Series[] = [];
  const p = cfg.strategies.darvas;
  for (const row of rows) {
    const s = row.series;
    if (!s || s.adj.length < p.lookback_high + 10) continue;
    const atr = atrSeries(s.adj, 14);
    const t = runDarvas(s.adj, p);
    const signals = new Map<number, { trigger: number; stopAdj: number; volOk: boolean }>();
    for (const e of t.events) if (e.type === 'BREAKOUT') signals.set(e.idx, { trigger: e.trigger, stopAdj: e.box.bottom - p.stop_buffer_atr * (atr[e.idx] ?? 0), volOk: e.volume_confirmed });
    const trailing = t.boxes.map((b) => ({ idx: b.confirmed_idx, bottom: b.bottom - p.stop_buffer_atr * (atr[b.confirmed_idx] ?? 0) }));
    out.push({ row, idx: new Map(s.dates.map((d, k) => [d, k])), atr, signals, trailing });
  }
  return out;
}

export function runBacktest(series: Series[], calendar: string[], prm: BtParams): BtResult {
  const dates = calendar.filter((d) => d >= prm.from && d <= prm.to);
  let cash = prm.initialCash;
  const open: (Trade & { stop: number; s: Series; lastIdx: number })[] = [];
  const trades: Trade[] = [];
  const skipped: BtResult['skipped'] = [];
  const pending: { s: Series; sigIdx: number; execDate: string }[] = [];
  const equity: number[] = [];
  const exposure: number[] = [];
  let costs = 0;
  const slip = prm.slippageBps / 10000;
  const raw = (s: Series, k: number) => s.row.series!.raw[k]!;
  const toRaw = (s: Series, k: number, adjPx: number) => adjPx * s.row.series!.factorAt(s.row.series!.dates[k]!);
  const fee = (q: number, px: number) => orderFee(dec(q), dec(px), prm.fees).toNumber();

  for (let di = 0; di < dates.length; di++) {
    const d = dates[di]!;
    // 1) process exits for open positions at today's prices
    for (let k = open.length - 1; k >= 0; k--) {
      const pos = open[k]!;
      const i = pos.s.idx.get(d);
      if (i === undefined) {
        // no bar today: if instrument delisted, exit at last close with haircut (stress assumption)
        const inactive = pos.s.row.series!.dates[pos.s.row.series!.dates.length - 1]! < d && pos.s.row.reasons.includes('DELISTED_INACTIVE');
        if (inactive) {
          const px = raw(pos.s, pos.lastIdx).close * (1 - prm.delistingHaircut);
          close(pos, k, d, px, 'DELISTED_HAIRCUT');
        }
        continue;
      }
      // split during holding: adjust qty/stop on raw scale (P&L unaffected)
      if (i > 0) {
        const f0 = pos.s.row.series!.factorAt(pos.s.row.series!.dates[i - 1]!);
        const f1 = pos.s.row.series!.factorAt(pos.s.row.series!.dates[i]!);
        if (Math.abs(f0 / f1 - 1) > 1e-9) {
          const ratio = f0 / f1;
          pos.qty *= ratio;
          pos.stop /= ratio;
          pos.entry_price /= ratio;
          pos.initial_stop /= ratio;
        }
      }
      // dividends
      const div = (pos.s.row.series!.tr && i > 0) ? divCash(pos.s, i) : 0;
      if (div > 0) {
        cash += div * pos.qty;
        pos.dividends += div * pos.qty;
      }
      const b = raw(pos.s, i);
      if (b.open <= pos.stop) close(pos, k, d, b.open * (1 - slip), 'GAP_THROUGH_STOP');
      else if (b.low <= pos.stop) close(pos, k, d, pos.stop * (1 - slip), 'STOP');
      else {
        // trail: raise to newest confirmed box bottom (raw scale), only upward
        const tb = [...pos.s.trailing].reverse().find((t) => t.idx <= i && t.idx > (pos.s.idx.get(pos.entry_date) ?? 0));
        if (tb) pos.stop = Math.max(pos.stop, toRaw(pos.s, i, tb.bottom));
      }
      pos.lastIdx = i;
    }
    // 2) execute pending entries at today's open
    for (let k = pending.length - 1; k >= 0; k--) {
      const pe = pending[k]!;
      if (pe.execDate !== d) continue;
      pending.splice(k, 1);
      const i = pe.s.idx.get(d);
      const sig = pe.s.signals.get(pe.sigIdx)!;
      if (i === undefined) {
        skipped.push({ symbol: pe.s.row.symbol, date: d, reason: 'NO_BAR_ON_EXECUTION_DAY' });
        continue;
      }
      if (open.length >= prm.maxPositions) {
        skipped.push({ symbol: pe.s.row.symbol, date: d, reason: 'MAX_POSITIONS' });
        continue;
      }
      const b = raw(pe.s, i);
      const trigRaw = toRaw(pe.s, i, sig.trigger);
      const atrRaw = toRaw(pe.s, i, pe.s.atr[pe.sigIdx] ?? 0);
      const stopRaw = toRaw(pe.s, i, sig.stopAdj);
      if (b.open > trigRaw + prm.maxExtensionAtr * atrRaw) {
        skipped.push({ symbol: pe.s.row.symbol, date: d, reason: 'GAP_BEYOND_MAX_EXTENSION' });
        continue;
      }
      const entry = b.open * (1 + slip);
      if (entry <= stopRaw || b.open <= stopRaw) {
        skipped.push({ symbol: pe.s.row.symbol, date: d, reason: 'OPEN_BELOW_STOP' });
        continue;
      }
      const eq = markToMarket(d);
      const rps = entry - stopRaw;
      let q = Math.floor(Math.min((eq * prm.riskPerTrade) / rps, cash / entry));
      while (q > 0 && q * entry + fee(q, entry) > cash) q--;
      if (q <= 0) {
        skipped.push({ symbol: pe.s.row.symbol, date: d, reason: 'INSUFFICIENT_CASH_OR_RISK' });
        continue;
      }
      const f = fee(q, entry);
      cash -= q * entry + f;
      costs += f + q * b.open * slip;
      const t = { symbol: pe.s.row.symbol, signal_date: pe.s.row.series!.dates[pe.sigIdx]!, entry_date: d, entry_price: entry, qty: q, initial_stop: stopRaw, exit_date: null, exit_price: null, exit_reason: null, fees: f, dividends: 0, pnl: null, r_multiple: null, stop: stopRaw, s: pe.s, lastIdx: i };
      open.push(t);
      // conservative same-day stop check (order of high/low unknown)
      if (b.low <= stopRaw) close(t, open.length - 1, d, stopRaw * (1 - slip), 'STOP_SAME_DAY_CONSERVATIVE');
    }
    // 3) new signals at today's close -> schedule for next eligible session(s)
    for (const s of series) {
      const i = s.idx.get(d);
      if (i === undefined) continue;
      const sig = s.signals.get(i);
      if (!sig) continue;
      if (prm.requireVolume && !sig.volOk) continue;
      if (raw(s, i).close < prm.minPrice) continue;
      if (open.some((o) => o.s === s) || pending.some((p) => p.s === s)) continue;
      const exec = dates[di + 1 + prm.executionDelay];
      if (exec) pending.push({ s, sigIdx: i, execDate: exec });
    }
    equity.push(markToMarket(d));
    exposure.push(open.reduce((t, o) => t + o.qty * lastClose(o, d), 0) / Math.max(1e-9, equity[equity.length - 1]!));
  }
  // close remaining at last close (marked, not realized)
  const lastD = dates[dates.length - 1];
  for (let k = open.length - 1; k >= 0; k--) if (lastD) close(open[k]!, k, lastD, lastClose(open[k]!, lastD) * (1 - slip), 'END_OF_TEST_MARK');
  // final point reflects liquidation value after exit costs (so equity change == sum of trade P&L)
  if (equity.length) equity[equity.length - 1] = cash;
  return { dates, equity, exposure, trades, skipped, costs };

  function lastClose(o: { s: Series; lastIdx: number }, d: string): number {
    const i = o.s.idx.get(d) ?? o.lastIdx;
    return raw(o.s, i).close;
  }
  function markToMarket(d: string): number {
    return cash + open.reduce((t, o) => t + o.qty * lastClose(o, d), 0);
  }
  function close(pos: Trade & { stop: number }, k: number, d: string, px: number, reason: string) {
    const f = fee(pos.qty, px);
    cash += pos.qty * px - f;
    costs += f + pos.qty * px * slip;
    pos.exit_date = d;
    pos.exit_price = px;
    pos.exit_reason = reason;
    pos.fees += f;
    pos.pnl = pos.qty * (px - pos.entry_price) - pos.fees + pos.dividends;
    const risk = pos.qty * (pos.entry_price - pos.initial_stop);
    pos.r_multiple = risk > 0 ? pos.pnl / risk : null;
    const { stop: _s, s: _x, lastIdx: _l, ...t } = pos as Trade & { stop: number; s: Series; lastIdx: number };
    trades.push(t);
    open.splice(k, 1);
  }
}

function divCash(s: Series, i: number): number {
  // Infer dividend per share (raw) from total-return vs price-return step: tr_t/tr_{t-1} = (c_t + div)/c_{t-1}
  const ser = s.row.series!;
  if (!ser.tr) return 0;
  const implied = (ser.tr[i]! / ser.tr[i - 1]!) * ser.adj[i - 1]!.close - ser.adj[i]!.close;
  return implied > 1e-9 ? implied * ser.factorAt(ser.dates[i]!) : 0;
}

export interface Metrics {
  total_return: number | null;
  cagr: number | null;
  ann_vol: number | null;
  max_drawdown: number | null;
  max_dd_duration_sessions: number | null;
  sharpe_rf0: number | null;
  sortino_rf0: number | null;
  exposure_avg: number | null;
  trades: number;
  win_rate: number | null;
  avg_win: number | null;
  avg_loss: number | null;
  expectancy_r: number | null;
  profit_factor: number | null;
  turnover_trades_per_year: number | null;
  cost_drag: number | null;
}

export function metrics(equity: number[], dates: string[], trades: Trade[], exposure: number[], costs: number): Metrics {
  const n = equity.length;
  if (n < 2) return { total_return: null, cagr: null, ann_vol: null, max_drawdown: null, max_dd_duration_sessions: null, sharpe_rf0: null, sortino_rf0: null, exposure_avg: null, trades: trades.length, win_rate: null, avg_win: null, avg_loss: null, expectancy_r: null, profit_factor: null, turnover_trades_per_year: null, cost_drag: null };
  const rets = equity.slice(1).map((v, k) => v / equity[k]! - 1);
  const years = n / 252;
  const tr = equity[n - 1]! / equity[0]! - 1;
  let peak = equity[0]!;
  let mdd = 0;
  let dur = 0;
  let maxDur = 0;
  for (const v of equity) {
    if (v >= peak) {
      peak = v;
      dur = 0;
    } else dur++;
    maxDur = Math.max(maxDur, dur);
    mdd = Math.min(mdd, v / peak - 1);
  }
  const sd = stdev(rets);
  const m = mean(rets)!;
  const downs = rets.filter((r) => r < 0);
  const dsd = downs.length > 1 ? Math.sqrt(downs.reduce((t, r) => t + r * r, 0) / downs.length) : null;
  const closed = trades.filter((t) => isNum(t.pnl));
  const wins = closed.filter((t) => t.pnl! > 0);
  const losses = closed.filter((t) => t.pnl! <= 0);
  const grossW = wins.reduce((t, x) => t + x.pnl!, 0);
  const grossL = -losses.reduce((t, x) => t + x.pnl!, 0);
  const rs = closed.map((t) => t.r_multiple).filter(isNum);
  return {
    total_return: tr,
    cagr: years > 0 ? (1 + tr) ** (1 / years) - 1 : null,
    ann_vol: sd !== null ? sd * Math.sqrt(252) : null,
    max_drawdown: mdd,
    max_dd_duration_sessions: maxDur,
    sharpe_rf0: sd ? (m / sd) * Math.sqrt(252) : null,
    sortino_rf0: dsd ? (m / dsd) * Math.sqrt(252) : null,
    exposure_avg: mean(exposure),
    trades: closed.length,
    win_rate: closed.length ? wins.length / closed.length : null,
    avg_win: wins.length ? grossW / wins.length : null,
    avg_loss: losses.length ? -grossL / losses.length : null,
    expectancy_r: rs.length ? mean(rs) : null,
    profit_factor: grossL > 0 ? grossW / grossL : null, // undefined if no losses
    turnover_trades_per_year: years > 0 ? closed.length / years : null,
    cost_drag: equity[0] ? costs / equity[0] : null,
  };
}

/** Buy-and-hold of the benchmark (total return if available) and cash baseline. */
export function buyAndHold(row: CompanyRow, dates: string[], initial: number): number[] {
  const s = row.series!;
  const px = s.tr ?? s.adj.map((b) => b.close);
  const idx = new Map(s.dates.map((d, k) => [d, k]));
  const first = dates.map((d) => idx.get(d)).find((x) => x !== undefined);
  if (first === undefined) return dates.map(() => initial);
  let last = px[first]!;
  return dates.map((d) => {
    const k = idx.get(d);
    if (k !== undefined) last = px[k]!;
    return (initial * last) / px[first]!;
  });
}

/** Simple monthly-rebalanced equal-weight top-decile 12-1 momentum with costs (baseline). */
export function momentumBaseline(rows: CompanyRow[], dates: string[], initial: number, slippageBps: number, feePct = 0.0005): number[] {
  const series = rows.filter((r) => r.series && r.series.adj.length > 260).map((r) => ({ r, idx: new Map(r.series!.dates.map((d, k) => [d, k])), px: r.series!.tr ?? r.series!.adj.map((b) => b.close) }));
  let eq = initial;
  let holdings: { s: (typeof series)[number]; w: number; ref: number }[] = [];
  const out: number[] = [];
  for (let di = 0; di < dates.length; di++) {
    const d = dates[di]!;
    // mark
    if (holdings.length) {
      let v = 0;
      for (const h of holdings) {
        const k = h.s.idx.get(d);
        const p = k !== undefined ? h.s.px[k]! : h.ref;
        v += h.w * (p / h.ref);
      }
      eq = v;
    }
    const monthEnd = di === dates.length - 1 || dates[di + 1]!.slice(0, 7) !== d.slice(0, 7);
    if (monthEnd) {
      const scores = series
        .map((s) => {
          const k = s.idx.get(d);
          if (k === undefined || k < 252) return null;
          return { s, m: s.px[k - 21]! / s.px[k - 252]! - 1, k };
        })
        .filter((x): x is { s: (typeof series)[number]; m: number; k: number } => x !== null)
        .sort((a, b) => b.m - a.m || a.s.r.symbol.localeCompare(b.s.r.symbol));
      const top = scores.slice(0, Math.max(1, Math.floor(scores.length / 10)));
      const cost = eq * (slippageBps / 10000 + feePct) * (holdings.length ? 2 : 1);
      eq -= cost;
      holdings = top.map((t) => ({ s: t.s, w: eq / top.length, ref: t.s.px[t.k]! }));
    }
    out.push(eq);
  }
  return out;
}
