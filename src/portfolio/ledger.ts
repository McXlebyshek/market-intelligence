/**
 * Manual, append-only ledger. Fills/stops/closes are recorded by the owner from broker confirmations.
 * Nothing here talks to a broker. Corrections are new reversal/adjustment events, never edits.
 */
import { Decimal } from 'decimal.js';
import { z } from 'zod';
import type { Db } from '../storage/db.js';
import { UserError } from '../quality/io.js';
import { dec } from './risk.js';

const money = z.string().regex(/^-?\d+(\.\d+)?$/, 'decimal string, e.g. "12.34"').or(z.number().finite().transform((n) => String(n)));
const qtyS = z.string().regex(/^\d+(\.\d+)?$/, 'positive decimal string').or(z.number().positive().finite().transform((n) => String(n)));
const iso = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'ISO date/time');
const externalId = z.string().min(3).max(80).regex(/^[A-Za-z0-9_.:-]+$/, 'letters, digits, _ . : -');
const ticker = z.string().min(1).max(12).regex(/^[A-Za-z0-9.-]+$/).transform((s) => s.toUpperCase());

export const PassportSchema = z.object({
  thesis: z.string().min(10),
  strategy: z.string().min(2),
  horizon: z.string().min(2),
  sources: z.array(z.string()).default([]),
  catalysts: z.array(z.object({ event: z.string(), date_or_condition: z.string().optional(), evidence: z.string().optional() })).default([]),
  scenarios: z.object({ bull: z.string(), base: z.string(), bear: z.string() }).partial().default({}),
  counterarguments: z.array(z.string()).default([]),
  invalidation: z.array(z.string()).min(1, 'at least one invalidation condition'),
  initial_stop_candidate: money.nullable().default(null),
  max_risk_usd: money.nullable().default(null),
  review_due: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  source_run_id: z.string().optional(),
  original_metrics: z.record(z.string(), z.union([z.number(), z.string(), z.null()])).default({}),
});

export const FillSchema = z.object({
  external_id: externalId,
  owner_confirmed: z.literal(true, { message: 'owner_confirmed must be true (you confirm this is a real/paper fill)' }),
  mode: z.enum(['paper', 'real']),
  position_id: externalId,
  ticker,
  side: z.literal('BUY'),
  quantity: qtyS,
  price: money,
  fees: money.default('0'),
  executed_at: iso,
  note: z.string().max(500).optional(),
  passport: PassportSchema.optional(),
});

export const StopSchema = z.object({
  external_id: externalId,
  owner_confirmed: z.literal(true),
  position_id: externalId,
  stop_price: money,
  status: z.enum(['CONFIRMED', 'NOT_SET', 'UNKNOWN', 'CANCELLED']),
  evidence: z.string().min(3).max(500),
  effective_at: iso,
});

export const CloseSchema = z.object({
  external_id: externalId,
  owner_confirmed: z.literal(true),
  position_id: externalId,
  quantity: qtyS,
  price: money,
  fees: money.default('0'),
  executed_at: iso,
  reason: z.string().max(500).optional(),
});

export const ReversalSchema = z.object({
  external_id: externalId,
  owner_confirmed: z.literal(true),
  position_id: externalId,
  reverses: externalId,
  reason: z.string().min(3),
  effective_at: iso,
});

export const PlanSchema = z.object({
  ticker,
  entry: z.number().positive(),
  stop: z.number().positive(),
  sector: z.string().optional(),
  note: z.string().optional(),
});

export const ReviewImportSchema = z.object({
  review_id: externalId,
  position_id: externalId.optional(),
  thesis_id: z.string().optional(),
  source: z.enum(['AI', 'OWNER']),
  reviewed_by_owner: z.literal(true, { message: 'review the AI output before importing' }),
  created_at: iso,
  action: z.enum(['HOLD', 'RAISE_STOP', 'REDUCE_REVIEW', 'EXIT_REVIEW', 'ADD_REVIEW', 'CHECK_BROKER', 'WAIT', 'INSUFFICIENT_DATA', 'DEEP_RESEARCH', 'WATCH', 'TOO_EXTENDED', 'REJECT', 'INVESTIGATE_ENTRY', 'NO_TRADE']),
  summary: z.string().min(3).max(5000),
  owner_decision: z.string().max(2000).optional(),
  tickers: z.array(ticker).default([]),
  thesis_revision: PassportSchema.partial().optional(),
});

export function parseOrThrow<T>(schema: z.ZodType<T>, data: unknown, what: string): T {
  const r = schema.safeParse(data);
  if (!r.success) throw new UserError(`Invalid ${what}: ${r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
  return r.data;
}

export interface PositionState {
  position_id: string;
  mode: 'paper' | 'real';
  symbol: string;
  instrument_id: string | null;
  strategy: string | null;
  opened_at: string;
  passport: Record<string, unknown>;
  qty: Decimal;
  cost_basis: Decimal; // includes buy fees
  avg_entry: Decimal | null;
  realized_pnl: Decimal;
  fees_total: Decimal;
  fills: { external_id: string; side: string; qty: string; price: string; fees: string; effective_at: string; recorded_at: string; kind: string }[];
  confirmed_stop: Decimal | null;
  stop_status: 'NOT_SET' | 'CONFIRMED' | 'UNKNOWN' | 'CANCELLED';
  stop_confirmed_at: string | null;
  status: 'OPEN' | 'CLOSED';
  closed_at: string | null;
}

export async function recordFill(db: Db, fill: z.infer<typeof FillSchema>, instrumentId: string | null): Promise<'RECORDED' | 'DUPLICATE'> {
  if (await db.one('SELECT 1 FROM transactions WHERE external_id = $1', [fill.external_id])) return 'DUPLICATE';
  const pos = await db.one('SELECT mode, symbol FROM positions WHERE position_id = $1', [fill.position_id]);
  const now = new Date().toISOString();
  if (!pos) {
    if (!fill.passport) throw new UserError(`New position ${fill.position_id} requires a passport (immutable original thesis)`);
    await db.run('INSERT INTO positions VALUES ($1, $2, $3, $4, NULL, $5, $6::TIMESTAMP, $7::JSON)', [fill.position_id, fill.mode, fill.ticker, instrumentId, fill.passport.strategy, now, JSON.stringify({ ...fill.passport, recorded_at: now, first_fill: fill.external_id })]);
  } else {
    if (pos.mode !== fill.mode) throw new UserError(`Position ${fill.position_id} is ${pos.mode}; paper and real ledgers are separate`);
    if (pos.symbol !== fill.ticker) throw new UserError(`Position ${fill.position_id} is ${pos.symbol}, not ${fill.ticker}`);
    if (fill.passport) throw new UserError('Passport is immutable; use thesis:import for revisions');
  }
  await db.run('INSERT INTO transactions VALUES ($1, $2, $3, $4, $5, $6, $7::TIMESTAMP, $8::TIMESTAMP, $9, NULL, $10)', [fill.external_id, fill.position_id, 'BUY', fill.quantity, fill.price, fill.fees, fill.executed_at, now, 'FILL', fill.note ?? null]);
  return 'RECORDED';
}

export async function recordClose(db: Db, c: z.infer<typeof CloseSchema>): Promise<'RECORDED' | 'DUPLICATE'> {
  if (await db.one('SELECT 1 FROM transactions WHERE external_id = $1', [c.external_id])) return 'DUPLICATE';
  const st = (await replayPositions(db)).find((p) => p.position_id === c.position_id);
  if (!st) throw new UserError(`Unknown position ${c.position_id}`);
  if (dec(c.quantity).gt(st.qty)) throw new UserError(`Close quantity ${c.quantity} exceeds open quantity ${st.qty.toString()}`);
  await db.run('INSERT INTO transactions VALUES ($1, $2, $3, $4, $5, $6, $7::TIMESTAMP, now(), $8, NULL, $9)', [c.external_id, c.position_id, 'SELL', c.quantity, c.price, c.fees, c.executed_at, 'FILL', c.reason ?? null]);
  return 'RECORDED';
}

export async function recordStop(db: Db, s: z.infer<typeof StopSchema>): Promise<'RECORDED' | 'DUPLICATE'> {
  if (await db.one('SELECT 1 FROM stop_events WHERE external_id = $1', [s.external_id])) return 'DUPLICATE';
  if (!(await db.one('SELECT 1 FROM positions WHERE position_id = $1', [s.position_id]))) throw new UserError(`Unknown position ${s.position_id}`);
  await db.run('INSERT INTO stop_events VALUES ($1, $2, $3, $4, $5, $6, $7::TIMESTAMP, now())', [s.external_id, s.position_id, 'OWNER_CONFIRMATION', s.stop_price, s.status, s.evidence, s.effective_at]);
  return 'RECORDED';
}

export async function recordReversal(db: Db, r: z.infer<typeof ReversalSchema>): Promise<'RECORDED' | 'DUPLICATE'> {
  if (await db.one('SELECT 1 FROM transactions WHERE external_id = $1', [r.external_id])) return 'DUPLICATE';
  const orig = await db.one('SELECT * FROM transactions WHERE external_id = $1 AND position_id = $2', [r.reverses, r.position_id]);
  if (!orig) throw new UserError(`Transaction ${r.reverses} not found in ${r.position_id}`);
  await db.run('INSERT INTO transactions VALUES ($1, $2, $3, $4, $5, $6, $7::TIMESTAMP, now(), $8, $9, $10)', [r.external_id, r.position_id, orig.side as string, orig.qty as string, orig.price as string, orig.fees as string, r.effective_at, 'REVERSAL', r.reverses, r.reason]);
  return 'RECORDED';
}

/** Replay the immutable ledger into position states (FIFO-free average cost; realized P&L includes fees). */
export async function replayPositions(db: Db, mode?: 'paper' | 'real'): Promise<PositionState[]> {
  const pos = await db.all(`SELECT position_id, mode, symbol, instrument_id, strategy, created_at::VARCHAR AS created_at, passport FROM positions ${mode ? 'WHERE mode = $1' : ''} ORDER BY created_at, position_id`, mode ? [mode] : []);
  const tx = await db.all(`SELECT external_id, position_id, side, qty, price, fees, strftime(effective_at, '%Y-%m-%dT%H:%M:%SZ') AS effective_at, strftime(recorded_at, '%Y-%m-%dT%H:%M:%SZ') AS recorded_at, kind, reverses FROM transactions ORDER BY effective_at, recorded_at, external_id`);
  const stops = await db.all(`SELECT position_id, stop_price, status, strftime(effective_at, '%Y-%m-%dT%H:%M:%SZ') AS effective_at FROM stop_events ORDER BY effective_at, recorded_at`);
  const reversed = new Set(tx.filter((t) => t.kind === 'REVERSAL').map((t) => t.reverses as string));
  return pos.map((p) => {
    const st: PositionState = {
      position_id: p.position_id as string,
      mode: p.mode as 'paper' | 'real',
      symbol: p.symbol as string,
      instrument_id: (p.instrument_id as string) ?? null,
      strategy: (p.strategy as string) ?? null,
      opened_at: p.created_at as string,
      passport: typeof p.passport === 'string' ? JSON.parse(p.passport) : (p.passport as Record<string, unknown>),
      qty: dec(0),
      cost_basis: dec(0),
      avg_entry: null,
      realized_pnl: dec(0),
      fees_total: dec(0),
      fills: [],
      confirmed_stop: null,
      stop_status: 'NOT_SET',
      stop_confirmed_at: null,
      status: 'OPEN',
      closed_at: null,
    };
    for (const t of tx.filter((x) => x.position_id === st.position_id)) {
      st.fills.push({ external_id: t.external_id as string, side: t.side as string, qty: t.qty as string, price: t.price as string, fees: t.fees as string, effective_at: t.effective_at as string, recorded_at: t.recorded_at as string, kind: t.kind as string });
      if (t.kind === 'REVERSAL' || reversed.has(t.external_id as string)) continue;
      const q = dec(t.qty as string);
      const px = dec(t.price as string);
      const fee = dec(t.fees as string);
      st.fees_total = st.fees_total.plus(fee);
      if (t.side === 'BUY') {
        st.qty = st.qty.plus(q);
        st.cost_basis = st.cost_basis.plus(q.mul(px)).plus(fee);
      } else {
        const avg = st.qty.gt(0) ? st.cost_basis.div(st.qty) : dec(0);
        st.realized_pnl = st.realized_pnl.plus(q.mul(px)).minus(fee).minus(q.mul(avg));
        st.cost_basis = st.cost_basis.minus(q.mul(avg));
        st.qty = st.qty.minus(q);
        if (st.qty.lte(0)) {
          st.status = 'CLOSED';
          st.closed_at = t.effective_at as string;
          st.cost_basis = dec(0);
        }
      }
    }
    st.avg_entry = st.qty.gt(0) ? st.cost_basis.div(st.qty) : null;
    // opened_at = first effective (non-reversed) BUY fill, not the time the record was typed in
    const firstBuy = st.fills.find((f) => f.side === 'BUY' && f.kind === 'FILL' && !reversed.has(f.external_id));
    if (firstBuy) st.opened_at = firstBuy.effective_at;
    for (const s of stops.filter((x) => x.position_id === st.position_id)) {
      st.stop_status = s.status as PositionState['stop_status'];
      st.confirmed_stop = s.status === 'CONFIRMED' && s.stop_price ? dec(s.stop_price as string) : null;
      st.stop_confirmed_at = s.effective_at as string;
    }
    return st;
  });
}
