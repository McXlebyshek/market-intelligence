/**
 * Alpaca Market Data adapter (READ-ONLY market data; never the trading API).
 * Endpoint shapes follow Alpaca docs as known at implementation time; the docs could not be fetched
 * during the provider audit (see docs/provider-audit.md) so this adapter is UNVERIFIED_LIVE until a probe passes.
 */
import { nyDate, sessionState } from '../core/calendar.js';
import type { Bar, Quote } from '../core/types.js';
import { ALLOWED_HOSTS, HttpClient, HttpError } from './http.js';
import type { BarsResult, MarketDataProvider, ProviderIssue, StreamResult, SymbolAction } from './types.js';

const DATA = 'https://data.alpaca.markets';

interface AlpacaBar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

function issueFrom(e: unknown, scope: string): ProviderIssue {
  if (e instanceof HttpError) {
    const code =
      e.status === 403 || e.status === 401 ? 'NOT_ENTITLED' : e.status === 429 ? 'RATE_LIMIT' : e.status && e.status >= 500 ? 'SERVER' : e.status === 404 ? 'NOT_FOUND' : e.status === null ? 'NETWORK' : 'OTHER';
    return { provider: 'alpaca', scope, code, message: e.message };
  }
  return { provider: 'alpaca', scope, code: 'OTHER', message: (e as Error).message };
}

function isNum(x: unknown): x is number {
  return typeof x === 'number' && Number.isFinite(x);
}

export function parseAlpacaBar(b: AlpacaBar): Bar | null {
  if (!b || typeof b.t !== 'string' || ![b.o, b.h, b.l, b.c, b.v].every(isNum)) return null;
  if (b.h < b.l || b.o <= 0 || b.c <= 0) return null;
  return { date: nyDate(b.t), open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v };
}

export class AlpacaProvider implements MarketDataProvider {
  readonly id = 'alpaca';
  constructor(
    private readonly http: HttpClient,
    private readonly keyId: string,
    private readonly secret: string,
    readonly feed: 'iex' | 'sip' | 'delayed_sip',
    private readonly chunk = 100,
  ) {
    if (!keyId || !secret) throw new Error('Alpaca credentials missing (ALPACA_API_KEY_ID / ALPACA_API_SECRET_KEY)');
  }

  private headers() {
    return { 'APCA-API-KEY-ID': this.keyId, 'APCA-API-SECRET-KEY': this.secret };
  }

  async getDailyBars(symbols: string[], from: string, to: string): Promise<BarsResult> {
    const bars = new Map<string, Bar[]>();
    const issues: ProviderIssue[] = [];
    for (let i = 0; i < symbols.length; i += this.chunk) {
      const group = symbols.slice(i, i + this.chunk);
      let token: string | null = null;
      let pages = 0;
      try {
        do {
          const q = new URLSearchParams({
            symbols: group.join(','),
            timeframe: '1Day',
            start: from,
            end: to,
            limit: '10000',
            adjustment: 'raw',
            feed: this.feed,
          });
          if (token) q.set('page_token', token);
          const res = await this.http.getJson<{ bars?: Record<string, AlpacaBar[]>; next_page_token?: string | null }>(
            `${DATA}/v2/stocks/bars?${q}`,
            this.headers(),
          );
          if (!res || typeof res !== 'object') throw new HttpError('Invalid payload', null, 'bars', false);
          for (const [sym, arr] of Object.entries(res.bars ?? {})) {
            const list = bars.get(sym) ?? [];
            for (const raw of arr ?? []) {
              const b = parseAlpacaBar(raw);
              if (b) list.push(b);
              else issues.push({ provider: this.id, scope: sym, code: 'INVALID_PAYLOAD', message: `invalid bar ${JSON.stringify(raw).slice(0, 120)}` });
            }
            bars.set(sym, list);
          }
          token = res.next_page_token ?? null;
          if (++pages > 10000) throw new Error('pagination guard tripped');
        } while (token);
      } catch (e) {
        for (const s of group) issues.push(issueFrom(e, s));
      }
    }
    for (const [s, list] of bars) {
      list.sort((a, b) => a.date.localeCompare(b.date));
      bars.set(
        s,
        list.filter((b, i) => i === 0 || b.date !== list[i - 1]!.date),
      );
    }
    return { bars, issues };
  }

  async getCorporateActions(symbols: string[], from: string, to: string): Promise<{ actions: SymbolAction[]; issues: ProviderIssue[] }> {
    const actions: SymbolAction[] = [];
    const issues: ProviderIssue[] = [];
    const fetchedAt = new Date().toISOString();
    for (let i = 0; i < symbols.length; i += this.chunk) {
      const group = symbols.slice(i, i + this.chunk);
      let token: string | null = null;
      try {
        do {
          const q = new URLSearchParams({
            symbols: group.join(','),
            types: 'forward_split,reverse_split,cash_dividend,name_change',
            start: from,
            end: to,
            limit: '1000',
          });
          if (token) q.set('page_token', token);
          type Ca = Record<string, unknown>;
          const res = await this.http.getJson<{ corporate_actions?: Record<string, Ca[]>; next_page_token?: string | null }>(
            `${DATA}/v1/corporate-actions?${q}`,
            this.headers(),
          );
          const ca = res.corporate_actions ?? {};
          for (const s of [...(ca.forward_splits ?? []), ...(ca.reverse_splits ?? [])]) {
            const newRate = Number(s.new_rate);
            const oldRate = Number(s.old_rate);
            if (!(newRate > 0 && oldRate > 0) || typeof s.ex_date !== 'string') continue;
            actions.push({
              symbol: String(s.symbol),
              type: 'SPLIT',
              effective_date: s.ex_date,
              announced_at: null,
              factor: newRate / oldRate,
              cash: null,
              source: 'alpaca:corporate-actions',
              // announcement time unknown: conservatively treat as known when fetched or at ex-date, whichever is earlier is NOT knowable
              available_at: `${s.ex_date}T00:00:00.000Z`,
              details: `${newRate}:${oldRate}`,
            });
          }
          for (const d of ca.cash_dividends ?? []) {
            if (typeof d.ex_date !== 'string') continue;
            actions.push({
              symbol: String(d.symbol),
              type: 'CASH_DIVIDEND',
              effective_date: d.ex_date,
              announced_at: null,
              factor: null,
              cash: Number(d.rate),
              source: 'alpaca:corporate-actions',
              available_at: `${d.ex_date}T00:00:00.000Z`,
              details: null,
            });
          }
          for (const n of ca.name_changes ?? []) {
            if (typeof n.process_date !== 'string') continue;
            actions.push({
              symbol: String(n.old_symbol),
              new_symbol: String(n.new_symbol),
              type: 'SYMBOL_CHANGE',
              effective_date: n.process_date,
              announced_at: null,
              factor: null,
              cash: null,
              source: 'alpaca:corporate-actions',
              available_at: fetchedAt,
              details: `${n.old_symbol} -> ${n.new_symbol}`,
            });
          }
          token = res.next_page_token ?? null;
        } while (token);
      } catch (e) {
        for (const s of group) issues.push(issueFrom(e, s));
      }
    }
    return { actions, issues };
  }

  async getSnapshots(symbols: string[]): Promise<{ quotes: Map<string, Quote>; issues: ProviderIssue[] }> {
    const quotes = new Map<string, Quote>();
    const issues: ProviderIssue[] = [];
    for (let i = 0; i < symbols.length; i += this.chunk) {
      const group = symbols.slice(i, i + this.chunk);
      try {
        const q = new URLSearchParams({ symbols: group.join(','), feed: this.feed });
        const raw = await this.http.getJson<Record<string, unknown>>(`${DATA}/v2/stocks/snapshots?${q}`, this.headers());
        const fetchedAt = new Date().toISOString();
        const body = (raw.snapshots as Record<string, unknown> | undefined) ?? raw;
        for (const s of group) {
          const snap = body[s] as Record<string, Record<string, unknown> | undefined> | undefined;
          if (!snap) {
            issues.push({ provider: this.id, scope: s, code: 'NOT_FOUND', message: 'no snapshot' });
            continue;
          }
          quotes.set(s, snapshotToQuote(s, snap, this.feed, fetchedAt));
        }
      } catch (e) {
        for (const s of group) issues.push(issueFrom(e, s));
      }
    }
    return { quotes, issues };
  }

  /** Short bounded stream: subscribe, collect, close. Never a permanent connection. */
  async stream(symbols: string[], seconds: number): Promise<StreamResult> {
    const url = `wss://stream.data.alpaca.markets/v2/${this.feed === 'delayed_sip' ? 'delayed_sip' : this.feed}`;
    const host = new URL(url).hostname;
    const result: StreamResult = { quotes: new Map(), messages: 0, trades: 0, dropped_out_of_order: 0, duplicates: 0, errors: [], seconds };
    if (!ALLOWED_HOSTS.has(host)) {
      result.errors.push('stream host not allowed');
      return result;
    }
    const WS = (globalThis as unknown as { WebSocket?: new (u: string) => WebSocketLike }).WebSocket;
    if (!WS) {
      result.errors.push('WebSocket not available in this Node version');
      return result;
    }
    const seenTrades = new Set<string>();
    const lastTs = new Map<string, string>();
    const want = symbols.slice(0, 30); // subscription cap for free plans is limited; keep small
    if (symbols.length > want.length) result.errors.push(`subscription capped at ${want.length} symbols`);
    await new Promise<void>((resolve) => {
      let ws: WebSocketLike;
      try {
        ws = new WS(url);
      } catch (e) {
        result.errors.push((e as Error).message);
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        resolve();
      }, seconds * 1000);
      ws.onerror = (ev: unknown) => result.errors.push(`ws error ${String((ev as { message?: string })?.message ?? '')}`);
      ws.onclose = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onmessage = (ev: { data: unknown }) => {
        let msgs: Record<string, unknown>[];
        try {
          msgs = JSON.parse(String(ev.data));
        } catch {
          result.errors.push('invalid stream payload');
          return;
        }
        for (const m of Array.isArray(msgs) ? msgs : [msgs]) {
          result.messages++;
          const T = m.T;
          if (T === 'success' && m.msg === 'connected') ws.send(JSON.stringify({ action: 'auth', key: this.keyId, secret: this.secret }));
          else if (T === 'success' && m.msg === 'authenticated') ws.send(JSON.stringify({ action: 'subscribe', trades: want, quotes: want }));
          else if (T === 'error') result.errors.push(`stream error ${m.code}: ${m.msg}`);
          else if (T === 't' || T === 'q') {
            const sym = String(m.S);
            const ts = String(m.t);
            const key = `${T}:${sym}`;
            if ((lastTs.get(key) ?? '') > ts) {
              result.dropped_out_of_order++;
              continue;
            }
            lastTs.set(key, ts);
            const q = result.quotes.get(sym) ?? emptyQuote(sym, this.feed);
            if (T === 't') {
              const id = `${sym}:${m.i}`;
              if (seenTrades.has(id)) {
                result.duplicates++;
                continue;
              }
              seenTrades.add(id);
              result.trades++;
              q.last_trade_price = Number(m.p);
              q.last_trade_size = Number(m.s);
              q.last_trade_at = ts;
              q.day_volume = (q.day_volume ?? 0) + Number(m.s); // partial: only trades seen in window
            } else {
              q.bid = Number(m.bp);
              q.ask = Number(m.ap);
              q.bid_size = Number(m.bs);
              q.ask_size = Number(m.as);
              q.quote_at = ts;
            }
            q.fetched_at = new Date().toISOString();
            q.session = sessionState(q.fetched_at);
            result.quotes.set(sym, q);
          }
        }
      };
    });
    for (const q of result.quotes.values()) {
      q.delay_note = `stream window ${seconds}s, feed=${this.feed}; day_volume counts only trades seen in window`;
      q.day_volume = null; // not a full-session volume; never compare with daily averages
    }
    return result;
  }
}

interface WebSocketLike {
  send(data: string): void;
  close(): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: (() => void) | null;
}

function emptyQuote(symbol: string, feed: string): Quote {
  return {
    instrument_id: '',
    symbol,
    bid: null,
    ask: null,
    bid_size: null,
    ask_size: null,
    quote_at: null,
    last_trade_price: null,
    last_trade_size: null,
    last_trade_at: null,
    day_open: null,
    day_high: null,
    day_low: null,
    day_volume: null,
    prev_close: null,
    feed,
    provider: 'alpaca',
    fetched_at: new Date().toISOString(),
    session: 'UNKNOWN',
    delay_note: null,
    halted: null,
  };
}

export function snapshotToQuote(symbol: string, snap: Record<string, Record<string, unknown> | undefined>, feed: string, fetchedAt: string): Quote {
  const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
  const str = (x: unknown) => (typeof x === 'string' ? x : null);
  const lq = snap.latestQuote ?? {};
  const lt = snap.latestTrade ?? {};
  const db = snap.dailyBar ?? {};
  const pb = snap.prevDailyBar ?? {};
  return {
    instrument_id: '',
    symbol,
    bid: num(lq.bp),
    ask: num(lq.ap),
    bid_size: num(lq.bs),
    ask_size: num(lq.as),
    quote_at: str(lq.t),
    last_trade_price: num(lt.p),
    last_trade_size: num(lt.s),
    last_trade_at: str(lt.t),
    day_open: num(db.o),
    day_high: num(db.h),
    day_low: num(db.l),
    day_volume: num(db.v),
    prev_close: num(pb.c),
    feed,
    provider: 'alpaca',
    fetched_at: fetchedAt,
    session: sessionState(fetchedAt),
    delay_note: feed === 'iex' ? 'IEX: single venue, not consolidated market' : feed === 'delayed_sip' ? 'delayed SIP (not live)' : null,
    halted: null,
  };
}
