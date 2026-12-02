/**
 * Hardened HTTP client for read-only data APIs.
 * - host allowlist (no brokerage/trading hosts at all)
 * - per-host rate limit, timeout, bounded retries with exponential backoff + jitter, Retry-After
 * - circuit breaker per host, response size cap
 * - only GET requests: nothing in this project ever submits orders
 */
import { redact } from '../quality/io.js';

export const ALLOWED_HOSTS = new Set([
  'data.alpaca.markets',
  'stream.data.alpaca.markets',
  'data.sec.gov',
  'www.sec.gov',
  'api.stlouisfed.org',
  'api.eia.gov',
  'www.nasdaqtrader.com',
]);

/** Hosts that must never be contacted (trading/brokerage). Checked in tests. */
export const FORBIDDEN_HOSTS = ['api.alpaca.markets', 'paper-api.alpaca.markets', 'broker-api.alpaca.markets'];

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly url: string,
    readonly retriable: boolean,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export type FetchLike = (url: string, init: { method: 'GET'; headers: Record<string, string>; signal: AbortSignal }) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export interface HttpOptions {
  timeoutMs: number;
  maxRetries: number;
  maxBytes: number;
  requestsPerSecond: Record<string, number>;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  breakerThreshold?: number;
}

export interface HttpStats {
  requests: number;
  retries: number;
  failures: number;
  bytes: number;
}

export class HttpClient {
  readonly stats: HttpStats = { requests: 0, retries: 0, failures: 0, bytes: 0 };
  private nextSlot = new Map<string, number>();
  private consecutiveFailures = new Map<string, number>();
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  constructor(private readonly opts: HttpOptions) {
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = opts.random ?? Math.random;
  }

  private async throttle(host: string): Promise<void> {
    const rps = this.opts.requestsPerSecond[host] ?? 2;
    const interval = 1000 / rps;
    const now = Date.now();
    const slot = Math.max(now, this.nextSlot.get(host) ?? 0);
    this.nextSlot.set(host, slot + interval);
    if (slot > now) await this.sleep(slot - now);
  }

  async getBytes(url: string, headers: Record<string, string> = {}): Promise<Buffer> {
    // Guard real network only; injected fetch implementations (contract tests) are offline by construction.
    if (process.env.MI_FORBID_NETWORK === '1' && !this.opts.fetchImpl) throw new HttpError('Network disabled (MI_FORBID_NETWORK=1)', null, redact(url), false);
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'wss:') throw new HttpError(`Only https allowed: ${u.protocol}`, null, url, false);
    if (FORBIDDEN_HOSTS.includes(u.hostname) || !ALLOWED_HOSTS.has(u.hostname))
      throw new HttpError(`Host not in allowlist: ${u.hostname}`, null, redact(url), false);
    const threshold = this.opts.breakerThreshold ?? 5;
    if ((this.consecutiveFailures.get(u.hostname) ?? 0) >= threshold)
      throw new HttpError(`Circuit open for ${u.hostname} after ${threshold} consecutive failures`, null, redact(url), false);
    let attempt = 0;
    for (;;) {
      await this.throttle(u.hostname);
      this.stats.requests++;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs);
      let status: number | null;
      let retryAfterMs: number | null = null;
      let err: HttpError;
      try {
        const res = await this.fetchImpl(url, { method: 'GET', headers, signal: ctrl.signal });
        status = res.status;
        if (status >= 200 && status < 300) {
          const len = Number(res.headers.get('content-length') ?? '0');
          if (len > this.opts.maxBytes) throw new HttpError(`Response too large: ${len}`, status, redact(url), false);
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length > this.opts.maxBytes) throw new HttpError(`Response too large: ${buf.length}`, status, redact(url), false);
          this.stats.bytes += buf.length;
          this.consecutiveFailures.set(u.hostname, 0);
          return buf;
        }
        const ra = res.headers.get('retry-after');
        if (ra) {
          const secs = Number(ra);
          retryAfterMs = Number.isFinite(secs) ? secs * 1000 : Math.max(0, new Date(ra).getTime() - Date.now());
        }
        const retriable = status === 429 || status >= 500;
        err = new HttpError(`HTTP ${status}`, status, redact(url), retriable);
      } catch (e) {
        if (e instanceof HttpError) err = e;
        else {
          const aborted = (e as Error).name === 'AbortError';
          err = new HttpError(aborted ? `Timeout after ${this.opts.timeoutMs}ms` : `Network error: ${(e as Error).message}`, null, redact(url), true);
        }
      } finally {
        clearTimeout(timer);
      }
      if (!err.retriable || attempt >= this.opts.maxRetries) {
        this.stats.failures++;
        if (err.retriable || err.status === null) this.consecutiveFailures.set(u.hostname, (this.consecutiveFailures.get(u.hostname) ?? 0) + 1);
        throw err;
      }
      attempt++;
      this.stats.retries++;
      const backoff = Math.min(60000, 500 * 2 ** (attempt - 1)) * (0.5 + this.random());
      await this.sleep(Math.min(120000, retryAfterMs ?? backoff));
    }
  }

  async getJson<T = unknown>(url: string, headers: Record<string, string> = {}): Promise<T> {
    const buf = await this.getBytes(url, { Accept: 'application/json', ...headers });
    try {
      return JSON.parse(buf.toString('utf8')) as T;
    } catch {
      throw new HttpError('Corrupt JSON payload', null, redact(url), false);
    }
  }

  async getText(url: string, headers: Record<string, string> = {}): Promise<string> {
    return (await this.getBytes(url, headers)).toString('utf8');
  }
}
