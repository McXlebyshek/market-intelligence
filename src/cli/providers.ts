import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../core/config.js';
import { AlpacaProvider } from '../providers/alpaca.js';
import { FixtureProvider } from '../providers/fixture.js';
import { FredProvider } from '../providers/fred.js';
import { HttpClient } from '../providers/http.js';
import { NasdaqTraderUniverse } from '../providers/nasdaqtrader.js';
import { SecProvider } from '../providers/sec.js';
import type { FundamentalsProvider, MacroProvider, MarketDataProvider, UniverseProvider } from '../providers/types.js';
import type { Db } from '../storage/db.js';

/** Minimal .env loader (no dependency). Never logs values. */
export function loadEnv(root: string): void {
  const p = path.join(root, '.env');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    const v = m[2]!.replace(/^["']|["']$/g, '');
    if (!(m[1]! in process.env)) process.env[m[1]!] = v;
  }
}

export interface Providers {
  market: MarketDataProvider;
  universe: UniverseProvider;
  fundamentals: FundamentalsProvider | null;
  macro: MacroProvider | null;
  http: HttpClient | null;
  blocked: string[];
}

export function makeHttp(cfg: Config): HttpClient {
  return new HttpClient({
    timeoutMs: cfg.providers.http_timeout_ms,
    maxRetries: cfg.providers.max_retries,
    maxBytes: cfg.providers.max_download_bytes,
    requestsPerSecond: {
      'data.sec.gov': cfg.providers.sec_requests_per_second,
      'www.sec.gov': cfg.providers.sec_requests_per_second,
      'data.alpaca.markets': 3, // conservative: free plan limits must be re-verified
      'api.stlouisfed.org': 2,
      'api.eia.gov': 1,
      'www.nasdaqtrader.com': 1,
    },
  });
}

/** Build providers from config. Missing credentials -> provider BLOCKED (never a silent mock). */
export function makeProviders(cfg: Config, db: Db | null, existingIds = new Map<string, string>()): Providers {
  const blocked: string[] = [];
  const fixture = new FixtureProvider();
  if (cfg.mode === 'offline') return { market: fixture, universe: fixture, fundamentals: fixture, macro: fixture, http: null, blocked };
  const http = makeHttp(cfg);
  let market: MarketDataProvider | null = null;
  if (cfg.providers.market === 'alpaca') {
    const k = process.env.ALPACA_API_KEY_ID ?? '';
    const s = process.env.ALPACA_API_SECRET_KEY ?? '';
    if (k && s) market = new AlpacaProvider(http, k, s, (process.env.ALPACA_FEED as 'iex' | 'sip' | 'delayed_sip') || cfg.providers.alpaca_feed);
    else blocked.push('alpaca: ALPACA_API_KEY_ID/ALPACA_API_SECRET_KEY not set');
  }
  let sec: SecProvider | null = null;
  const ua = process.env.SEC_USER_AGENT ?? '';
  if (cfg.providers.fundamentals === 'sec') {
    if (/\S+@\S+/.test(ua)) sec = new SecProvider(http, ua);
    else blocked.push('sec: SEC_USER_AGENT with contact email not set');
  }
  let macro: MacroProvider | null = null;
  if (cfg.providers.macro === 'fred') {
    if (process.env.FRED_API_KEY) macro = new FredProvider(http, process.env.FRED_API_KEY);
    else blocked.push('fred: FRED_API_KEY not set');
  }
  const sicCache = new Map<string, { sic: string | null; fye: string | null; name: string; country: string | null } | null>();
  const universe = new NasdaqTraderUniverse(http, sec, existingIds, async (cik) => {
    if (sicCache.has(cik)) return sicCache.get(cik)!;
    if (db) {
      const r = await db.one('SELECT sic, fiscal_year_end, legal_name, country FROM issuers WHERE cik = $1 AND sic IS NOT NULL', [cik]);
      if (r) {
        const v = { sic: r.sic as string, fye: r.fiscal_year_end as string, name: r.legal_name as string, country: r.country as string };
        sicCache.set(cik, v);
        return v;
      }
    }
    if (!sec) return null;
    const s = await sec.submissions(cik);
    const v = { sic: s.sic, fye: s.fiscalYearEnd, name: s.name, country: s.stateOfIncorporation };
    sicCache.set(cik, v);
    return v;
  });
  if (!market) {
    // Market data is required for any scan; fail loudly instead of substituting fixtures.
    throw Object.assign(new Error(`Live market data provider unavailable: ${blocked.join('; ')}`), { blocked });
  }
  return { market, universe, fundamentals: sec, macro, http, blocked };
}
