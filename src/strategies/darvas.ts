/**
 * Darvas Box research formalization (not the author's exact method, no proven edge).
 *
 * State machine over COMPLETED sessions only:
 *  SEEK_TOP: high[i] > max(high[i-lookback..i-1]) -> candidate ceiling U (CONFIRM_TOP).
 *  CONFIRM_TOP: a higher high restarts; after `confirm` sessions without a higher high U is confirmed.
 *  CONFIRM_BOTTOM: L = min low since the ceiling session; a lower low resets the count; a high above U before
 *    L is confirmed cancels the unfinished box (new candidate ceiling). After `confirm` sessions without a lower
 *    low the box is confirmed (BOX).
 *  BOX: close > U + buffer*ATR -> breakout signal on that close (entry would be the NEXT session in replay).
 *    close < L -> breakdown (archived). Too deep / too old -> archived. Nothing is ever redrawn retroactively.
 * Each box records when it formed (ceiling session), when it was confirmed and first available (confirm session).
 */
import { atrSeries, rvol } from '../analytics/indicators.js';
import type { Bar } from '../core/types.js';
import { baseResult, r4, type SetupResult, type StrategyInput } from './types.js';

export interface DarvasParams {
  lookback_high: number;
  confirm_sessions: number;
  min_duration: number;
  max_duration: number;
  max_depth: number;
  breakout_buffer_atr: number;
  stop_buffer_atr: number;
  rvol_confirm: number;
  max_extension_atr: number;
}

export interface DarvasBox {
  top: number;
  bottom: number;
  top_idx: number;
  top_date: string;
  bottom_date: string;
  confirmed_idx: number;
  confirmed_date: string; // first session the box is known
  end_idx: number | null;
  end_date: string | null;
  outcome: 'ACTIVE' | 'BREAKOUT' | 'BREAKDOWN' | 'TOO_DEEP' | 'TOO_OLD' | 'TOO_SHORT';
  breakout_rvol: number | null;
}

export interface DarvasEvent {
  idx: number;
  date: string;
  type: 'BREAKOUT' | 'BREAKDOWN' | 'FAILED_BREAKOUT';
  box: DarvasBox;
  trigger: number;
  close: number;
  volume_confirmed: boolean;
}

export interface DarvasTrace {
  boxes: DarvasBox[];
  events: DarvasEvent[];
  state: 'SEEK_TOP' | 'CONFIRM_TOP' | 'CONFIRM_BOTTOM' | 'BOX';
  pending: { top: number; top_idx: number; bottom: number | null } | null;
  atr: (number | null)[];
}

/** Run the state machine over bars[0..end]. Pure and deterministic; uses no bar after `end`. */
export function runDarvas(bars: readonly Bar[], p: DarvasParams, end = bars.length - 1): DarvasTrace {
  const atr = atrSeries(bars.slice(0, end + 1), 14);
  const vols = bars.map((b) => b.volume);
  const boxes: DarvasBox[] = [];
  const events: DarvasEvent[] = [];
  let state = 'SEEK_TOP' as DarvasTrace['state'];
  let U = 0;
  let topIdx = -1;
  let topCount = 0;
  let L = 0;
  let bottomIdx = -1;
  let bottomCount = 0;
  let box = null as DarvasBox | null;
  const watchFailed: { ev: DarvasEvent; until: number }[] = [];

  const startTop = (j: number) => {
    U = bars[j]!.high;
    topIdx = j;
    topCount = 0;
    state = 'CONFIRM_TOP';
  };

  for (let j = p.lookback_high; j <= end; j++) {
    const b = bars[j]!;
    // failed breakout tracking (close back inside the box within 10 sessions)
    for (let k = watchFailed.length - 1; k >= 0; k--) {
      const w = watchFailed[k]!;
      if (j > w.until) watchFailed.splice(k, 1);
      else if (b.close < w.ev.box.top) {
        events.push({ ...w.ev, idx: j, date: b.date, type: 'FAILED_BREAKOUT', close: b.close });
        watchFailed.splice(k, 1);
      }
    }
    if (state === 'SEEK_TOP') {
      let prior = -Infinity;
      for (let k = j - p.lookback_high; k < j; k++) prior = Math.max(prior, bars[k]!.high);
      if (b.high > prior) startTop(j);
      continue;
    }
    if (state === 'CONFIRM_TOP') {
      if (b.high > U) {
        startTop(j);
        continue;
      }
      topCount++;
      if (topCount >= p.confirm_sessions) {
        // Bottom tracking starts at the ceiling session
        L = Infinity;
        for (let k = topIdx; k <= j; k++)
          if (bars[k]!.low <= L) {
            L = bars[k]!.low;
            bottomIdx = k;
          }
        bottomCount = j - bottomIdx;
        state = 'CONFIRM_BOTTOM';
        if (bottomCount >= p.confirm_sessions) state = confirmBox(j);
      }
      continue;
    }
    if (state === 'CONFIRM_BOTTOM') {
      if (b.high > U) {
        startTop(j); // unfinished box cancelled by a higher high
        continue;
      }
      if (b.low < L) {
        L = b.low;
        bottomIdx = j;
        bottomCount = 0;
      } else bottomCount++;
      if (bottomCount >= p.confirm_sessions) state = confirmBox(j);
      continue;
    }
    if (state === 'BOX' && box) {
      const a = atr[j];
      const duration = j - box.top_idx + 1;
      const trigger = box.top + (a ?? 0) * p.breakout_buffer_atr;
      if ((box.top - box.bottom) / box.top > p.max_depth) {
        archive(j, 'TOO_DEEP');
        continue;
      }
      if (b.close > trigger && a !== null) {
        if (duration < p.min_duration) {
          archive(j, 'TOO_SHORT');
          startTop(j);
          continue;
        }
        const rv = rvol(vols, 20, j);
        box.breakout_rvol = rv;
        const ev: DarvasEvent = { idx: j, date: b.date, type: 'BREAKOUT', box, trigger, close: b.close, volume_confirmed: rv !== null && rv >= p.rvol_confirm };
        events.push(ev);
        watchFailed.push({ ev, until: j + 10 });
        archive(j, 'BREAKOUT');
        startTop(j); // the breakout high is the next ceiling candidate
        continue;
      }
      if (b.close < box.bottom) {
        events.push({ idx: j, date: b.date, type: 'BREAKDOWN', box, trigger: box.bottom, close: b.close, volume_confirmed: false });
        archive(j, 'BREAKDOWN');
        continue;
      }
      if (duration > p.max_duration) {
        archive(j, 'TOO_OLD');
        continue;
      }
    }
  }

  function confirmBox(j: number): DarvasTrace['state'] {
    box = {
      top: U,
      bottom: L,
      top_idx: topIdx,
      top_date: bars[topIdx]!.date,
      bottom_date: bars[bottomIdx]!.date,
      confirmed_idx: j,
      confirmed_date: bars[j]!.date,
      end_idx: null,
      end_date: null,
      outcome: 'ACTIVE',
      breakout_rvol: null,
    };
    boxes.push(box);
    if ((U - L) / U > p.max_depth) {
      archive(j, 'TOO_DEEP');
      return 'SEEK_TOP';
    }
    return 'BOX';
  }

  function archive(j: number, outcome: DarvasBox['outcome']) {
    if (box) {
      box.end_idx = j;
      box.end_date = bars[j]!.date;
      box.outcome = outcome;
    }
    box = null;
    state = 'SEEK_TOP';
  }

  return {
    boxes,
    events,
    state,
    pending: state === 'CONFIRM_TOP' || state === 'CONFIRM_BOTTOM' ? { top: U, top_idx: topIdx, bottom: state === 'CONFIRM_BOTTOM' ? L : null } : null,
    atr,
  };
}

export function evaluateDarvas(inp: StrategyInput): SetupResult {
  const p = inp.cfg.darvas;
  const res = baseResult('darvas', 'darvas-1.0', inp);
  const bars = inp.adj;
  res.conditions_total = 5;
  if (bars.length < p.lookback_high + 30) {
    res.status = 'INSUFFICIENT_DATA';
    res.missing.push(`need >= ${p.lookback_high + 30} sessions, have ${bars.length}`);
    return res;
  }
  const t = runDarvas(bars, p);
  const i = bars.length - 1;
  const last = bars[i]!;
  const atr = t.atr[i] ?? null;
  if (atr === null) {
    res.status = 'INSUFFICIENT_DATA';
    res.missing.push('ATR14');
    return res;
  }
  // context conditions (independent filters, reported not averaged)
  const ctx = {
    trend_ok: inp.price.above_sma200 === true && (inp.price.sma200_slope_20 ?? -1) > 0,
    rs_ok: (inp.price.rs_126 ?? -1) > 0,
    near_high: (inp.price.dist_52w_high ?? -1) > -0.15,
    fundamentals_ok: inp.fund ? (inp.fund.revenue_yoy ?? -1) > 0 : null,
  };
  res.evidence = {
    trend_above_rising_sma200: ctx.trend_ok,
    rs_126_positive: ctx.rs_ok,
    within_15pct_of_52w_high: ctx.near_high,
    revenue_growth_positive: ctx.fundamentals_ok,
    atr14: r4(atr),
    boxes_found: t.boxes.length,
  };
  if (ctx.fundamentals_ok === null) res.missing.push('fundamentals (independent filter)');
  if (!ctx.trend_ok) res.risk_flags.push('TREND_NOT_CONFIRMED');
  if (!ctx.rs_ok) res.risk_flags.push('WEAK_RS');
  const lastEvent = t.events[t.events.length - 1];
  const activeBox = t.boxes.find((b) => b.outcome === 'ACTIVE');
  const setBox = (b: DarvasBox) => {
    res.support = r4(b.bottom);
    res.resistance = r4(b.top);
    res.trigger = r4(b.top + p.breakout_buffer_atr * atr);
    res.trigger_rule = `daily close > box top ${r4(b.top)} + ${p.breakout_buffer_atr} x ATR14; entry = next session (replay)`;
    res.initial_stop_candidates = [
      { method: 'box_bottom_minus_buffer', price: r4(b.bottom - p.stop_buffer_atr * atr)!, note: `L ${r4(b.bottom)} - ${p.stop_buffer_atr} ATR` },
      { method: 'atr_2x_from_trigger', price: r4(b.top + p.breakout_buffer_atr * atr - 2 * atr)!, note: 'trigger - 2 ATR (alternative)' },
    ];
    const swing = Math.min(...bars.slice(Math.max(0, i - 9)).map((x) => x.low));
    res.initial_stop_candidates.push({ method: 'swing_low_10_minus_buffer', price: r4(swing - p.stop_buffer_atr * atr)!, note: '10-session low - buffer' });
    res.invalidation = `close < box bottom ${r4(b.bottom)}`;
    res.evidence.box_top_date = b.top_date;
    res.evidence.box_confirmed_date = b.confirmed_date;
    res.evidence.box_depth = r4((b.top - b.bottom) / b.top);
    res.evidence.box_duration_sessions = (b.end_idx ?? i) - b.top_idx + 1;
    res.available_at = b.confirmed_date;
  };
  const met = [ctx.trend_ok, ctx.rs_ok, ctx.near_high, ctx.fundamentals_ok === true].filter(Boolean).length;
  if (lastEvent && lastEvent.idx === i && lastEvent.type === 'BREAKOUT') {
    setBox(lastEvent.box);
    res.status = 'TRIGGERED';
    res.reason_codes.push(lastEvent.volume_confirmed ? 'BREAKOUT_VOLUME_CONFIRMED' : 'BREAKOUT_PRICE_ONLY');
    res.evidence.breakout_rvol20 = r4(lastEvent.box.breakout_rvol);
    res.evidence.price_only_signal = true;
    res.evidence.volume_confirmed_signal = lastEvent.volume_confirmed;
    res.available_at = last.date;
    res.conditions_met = met + 1;
  } else if (lastEvent && lastEvent.type === 'FAILED_BREAKOUT' && i - lastEvent.idx <= 5) {
    setBox(lastEvent.box);
    res.status = 'FAILED';
    res.reason_codes.push('FAILED_BREAKOUT_BACK_IN_BOX');
    res.risk_flags.push('FAILED_BREAKOUT');
    res.conditions_met = met;
  } else if (lastEvent && lastEvent.type === 'BREAKOUT' && i - lastEvent.idx <= 10) {
    setBox(lastEvent.box);
    const ext = (last.close - (lastEvent.trigger)) / atr;
    res.evidence.sessions_since_breakout = i - lastEvent.idx;
    res.evidence.extension_atr = r4(ext);
    if (ext > p.max_extension_atr) {
      res.status = 'EXTENDED';
      res.reason_codes.push('PRICE_EXTENDED_BEYOND_TRIGGER');
    } else {
      res.status = 'TRIGGERED';
      res.reason_codes.push('RECENT_BREAKOUT_WITHIN_EXTENSION');
    }
    res.conditions_met = met + 1;
  } else if (activeBox) {
    setBox(activeBox);
    const dist = (res.trigger! - last.close) / atr;
    res.evidence.distance_to_trigger_atr = r4(dist);
    res.status = 'READY';
    res.reason_codes.push('BOX_CONFIRMED_AWAITING_BREAKOUT');
    res.conditions_met = met;
  } else if (t.pending) {
    res.status = 'FORMING';
    res.resistance = r4(t.pending.top);
    res.support = r4(t.pending.bottom);
    res.reason_codes.push(t.pending.bottom === null ? 'CEILING_UNCONFIRMED' : 'FLOOR_UNCONFIRMED');
    res.conditions_met = met;
  } else {
    res.status = 'WAIT';
    res.reason_codes.push(lastEvent?.type === 'BREAKDOWN' ? 'RECENT_BREAKDOWN' : 'NO_ACTIVE_BOX');
    res.conditions_met = met;
  }
  if (inp.marketRegime === 'WEAK') res.risk_flags.push('WEAK_MARKET_REGIME');
  return res;
}
