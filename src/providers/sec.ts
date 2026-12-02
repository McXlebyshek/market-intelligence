/**
 * SEC EDGAR adapter (no API key; requires an identifying User-Agent with the OWNER's contact; <=10 req/s, default 4).
 * Endpoints verified against https://www.sec.gov/search-filings/edgar-application-programming-interfaces (see provider audit).
 */
import fs from 'node:fs';
import zlib from 'node:zlib';
import type { Fact, Filing } from '../core/types.js';
import { HttpClient } from './http.js';
import type { FundamentalsProvider } from './types.js';

export function padCik(cik: string | number): string {
  return String(cik).replace(/\D/g, '').padStart(10, '0');
}

interface CompanyFactsJson {
  cik?: number;
  facts?: Record<string, Record<string, { units?: Record<string, { start?: string; end: string; val: number; accn: string; fy?: number; fp?: string; form?: string; filed: string; frame?: string }[]> }>>;
}

/** Parse SEC companyfacts JSON into flat facts. Invalid rows are skipped and counted. */
export function parseCompanyFacts(json: CompanyFactsJson, cik: string): { facts: Fact[]; skipped: number } {
  const facts: Fact[] = [];
  let skipped = 0;
  for (const [taxonomy, tags] of Object.entries(json.facts ?? {})) {
    for (const [tag, body] of Object.entries(tags ?? {})) {
      for (const [unit, rows] of Object.entries(body.units ?? {})) {
        for (const r of rows ?? []) {
          if (typeof r.end !== 'string' || typeof r.filed !== 'string' || typeof r.accn !== 'string' || typeof r.val !== 'number' || !Number.isFinite(r.val)) {
            skipped++;
            continue;
          }
          facts.push({
            cik,
            taxonomy,
            tag,
            unit,
            start: r.start ?? null,
            end: r.end,
            value: r.val,
            accession: r.accn,
            fy: r.fy ?? null,
            fp: r.fp ?? null,
            form: r.form ?? '',
            filed: r.filed,
            frame: r.frame ?? null,
          });
        }
      }
    }
  }
  return { facts, skipped };
}

export interface SecSubmissions {
  cik: string;
  name: string;
  sic: string | null;
  sicDescription: string | null;
  fiscalYearEnd: string | null;
  tickers: string[];
  exchanges: string[];
  stateOfIncorporation: string | null;
  filings: Filing[];
}

export function parseSubmissions(j: Record<string, unknown>): SecSubmissions {
  const cik = padCik(String(j.cik ?? ''));
  const recent = ((j.filings as Record<string, unknown> | undefined)?.recent ?? {}) as Record<string, unknown[]>;
  const filings: Filing[] = [];
  const n = (recent.accessionNumber ?? []).length;
  for (let i = 0; i < n; i++) {
    const acc = String(recent.accessionNumber![i]);
    const form = String(recent.form?.[i] ?? '');
    const doc = String(recent.primaryDocument?.[i] ?? '');
    filings.push({
      cik,
      accession: acc,
      form,
      period_end: (recent.reportDate?.[i] as string) || null,
      accepted_at: (recent.acceptanceDateTime?.[i] as string) || null,
      filed_date: String(recent.filingDate?.[i] ?? ''),
      url: doc ? `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${acc.replace(/-/g, '')}/${doc}` : null,
      is_amendment: form.endsWith('/A'),
    });
  }
  return {
    cik,
    name: String(j.name ?? ''),
    sic: (j.sic as string) || null,
    sicDescription: (j.sicDescription as string) || null,
    fiscalYearEnd: (j.fiscalYearEnd as string) || null,
    tickers: (j.tickers as string[]) ?? [],
    exchanges: (j.exchanges as string[]) ?? [],
    stateOfIncorporation: (j.stateOfIncorporation as string) || null,
    filings,
  };
}

export class SecProvider implements FundamentalsProvider {
  readonly id = 'sec';
  constructor(
    private readonly http: HttpClient,
    private readonly userAgent: string,
  ) {
    if (!/\S+@\S+/.test(userAgent)) throw new Error('SEC_USER_AGENT must identify you and include a contact email (SEC fair access policy)');
  }

  private h() {
    return { 'User-Agent': this.userAgent };
  }

  async tickerMap(): Promise<{ cik: string; name: string; ticker: string; exchange: string | null }[]> {
    // company_tickers_exchange.json is not listed on the API page; fall back to company_tickers.json if missing.
    try {
      const j = await this.http.getJson<{ fields: string[]; data: unknown[][] }>('https://www.sec.gov/files/company_tickers_exchange.json', this.h());
      const ix = (f: string) => j.fields.indexOf(f);
      return j.data.map((r) => ({ cik: padCik(String(r[ix('cik')])), name: String(r[ix('name')]), ticker: String(r[ix('ticker')]), exchange: (r[ix('exchange')] as string) ?? null }));
    } catch {
      const j = await this.http.getJson<Record<string, { cik_str: number; ticker: string; title: string }>>('https://www.sec.gov/files/company_tickers.json', this.h());
      return Object.values(j).map((r) => ({ cik: padCik(r.cik_str), name: r.title, ticker: r.ticker, exchange: null }));
    }
  }

  async submissions(cik: string): Promise<SecSubmissions> {
    const j = await this.http.getJson<Record<string, unknown>>(`https://data.sec.gov/submissions/CIK${padCik(cik)}.json`, this.h());
    return parseSubmissions(j);
  }

  async getCompanyFacts(cik: string): Promise<{ facts: Fact[]; filings: Filing[] } | null> {
    try {
      const j = await this.http.getJson<CompanyFactsJson>(`https://data.sec.gov/api/xbrl/companyfacts/CIK${padCik(cik)}.json`, this.h());
      return { facts: parseCompanyFacts(j, padCik(cik)).facts, filings: [] };
    } catch (e) {
      if ((e as { status?: number }).status === 404) return null;
      throw e;
    }
  }
}

/**
 * Minimal ZIP reader for SEC bulk archives (companyfacts.zip, submissions.zip): central directory + deflate.
 * Bounded: max entries, max uncompressed bytes per entry. ZIP64 archives are rejected explicitly.
 */
export function* readZipEntries(
  file: string,
  opts: { maxEntries?: number; maxEntryBytes?: number; filter?: (name: string) => boolean } = {},
): Generator<{ name: string; data: Buffer }> {
  const maxEntries = opts.maxEntries ?? 100000;
  const maxEntryBytes = opts.maxEntryBytes ?? 300_000_000;
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const tailLen = Math.min(size, 65557);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
    if (eocd < 0) throw new Error('Not a zip file (EOCD not found)');
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOff = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdOff === 0xffffffff) throw new Error('ZIP64 archives are not supported by this reader');
    if (count > maxEntries) throw new Error(`Too many zip entries: ${count}`);
    const cd = Buffer.alloc(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOff);
    let p = 0;
    for (let k = 0; k < count; k++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('Corrupt central directory');
      const method = cd.readUInt16LE(p + 10);
      const csize = cd.readUInt32LE(p + 20);
      const usize = cd.readUInt32LE(p + 24);
      const nlen = cd.readUInt16LE(p + 28);
      const xlen = cd.readUInt16LE(p + 30);
      const clen = cd.readUInt16LE(p + 32);
      const lho = cd.readUInt32LE(p + 42);
      const name = cd.toString('utf8', p + 46, p + 46 + nlen);
      p += 46 + nlen + xlen + clen;
      if (name.includes('..') || name.startsWith('/')) continue; // never trust paths
      if (opts.filter && !opts.filter(name)) continue;
      if (usize > maxEntryBytes || csize === 0xffffffff) throw new Error(`Entry too large: ${name}`);
      const lh = Buffer.alloc(30);
      fs.readSync(fd, lh, 0, 30, lho);
      const dataOff = lho + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
      const comp = Buffer.alloc(csize);
      fs.readSync(fd, comp, 0, csize, dataOff);
      let data: Buffer;
      if (method === 0) data = comp;
      else if (method === 8) data = zlib.inflateRawSync(comp, { maxOutputLength: maxEntryBytes });
      else throw new Error(`Unsupported zip method ${method} for ${name}`);
      yield { name, data };
    }
  } finally {
    fs.closeSync(fd);
  }
}
