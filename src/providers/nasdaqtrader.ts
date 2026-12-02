/**
 * Universe from Nasdaq Trader symbol directory (current listings only; NOT a historical universe)
 * joined with SEC ticker->CIK mapping and SEC submissions for SIC.
 */
import { hashString } from '../core/math.js';
import type { Instrument, InstrumentType } from '../core/types.js';
import { HttpClient } from './http.js';
import type { SecProvider } from './sec.js';
import type { ProviderIssue, UniverseProvider, UniverseRecord } from './types.js';

export interface DirectoryRow {
  symbol: string;
  name: string;
  exchange: string;
  etf: boolean;
  testIssue: boolean;
}

const OTHER_EXCHANGE: Record<string, string> = { A: 'NYSE_AMERICAN', N: 'NYSE', P: 'ARCA', Z: 'BATS', V: 'IEX' };

export function parseNasdaqListed(text: string): DirectoryRow[] {
  const lines = text.split(/\r?\n/).filter((l) => l && !l.startsWith('File Creation Time'));
  const head = lines.shift()?.split('|') ?? [];
  const ix = (n: string) => head.indexOf(n);
  return lines.map((l) => {
    const c = l.split('|');
    return { symbol: c[ix('Symbol')]!, name: c[ix('Security Name')]!, exchange: 'NASDAQ', etf: c[ix('ETF')] === 'Y', testIssue: c[ix('Test Issue')] === 'Y' };
  });
}

export function parseOtherListed(text: string): DirectoryRow[] {
  const lines = text.split(/\r?\n/).filter((l) => l && !l.startsWith('File Creation Time'));
  const head = lines.shift()?.split('|') ?? [];
  const ix = (n: string) => head.indexOf(n);
  return lines.map((l) => {
    const c = l.split('|');
    return {
      symbol: c[ix('ACT Symbol')]!,
      name: c[ix('Security Name')]!,
      exchange: OTHER_EXCHANGE[c[ix('Exchange')]!] ?? `OTHER_${c[ix('Exchange')]}`,
      etf: c[ix('ETF')] === 'Y',
      testIssue: c[ix('Test Issue')] === 'Y',
    };
  });
}

/** Heuristic security-type classification from the security name. Ambiguous -> OTHER (kept, reported). */
export function classifySecurity(name: string, etf: boolean): { type: InstrumentType; shareClass: string | null } {
  const n = name.toLowerCase();
  const cls = /class ([a-z])\b/i.exec(name)?.[1]?.toUpperCase() ?? null;
  if (etf) return { type: 'ETF', shareClass: null };
  if (/\bwarrants?\b/.test(n)) return { type: 'WARRANT', shareClass: null };
  if (/\bunits?\b/.test(n)) return { type: 'UNIT', shareClass: null };
  if (/\brights?\b/.test(n)) return { type: 'RIGHT', shareClass: null };
  if (/preferred|depositary shares? each representing|\bnotes? due\b|debentures?|% (series|senior)/.test(n)) return { type: 'PREFERRED', shareClass: null };
  if (/american depositary|\bads\b|\badr\b/.test(n)) return { type: 'ADR', shareClass: cls };
  if (/acquisition corp/.test(n)) return { type: 'SPAC', shareClass: cls };
  if (/\bfund\b|closed[- ]end|\btrust\b.*\bunits?\b/.test(n)) return { type: 'FUND', shareClass: null };
  if (/common stock|ordinary shares|common shares|class [a-z] (common|ordinary)|\bshares\b/.test(n)) return { type: 'COMMON', shareClass: cls };
  return { type: 'OTHER', shareClass: cls };
}

export const SIC_SECTOR: [number, number, string][] = [
  [100, 999, 'Materials'],
  [1000, 1299, 'Materials'],
  [1300, 1399, 'Energy'],
  [1400, 1499, 'Materials'],
  [1500, 1799, 'Industrials'],
  [2000, 2199, 'Consumer'],
  [2200, 2399, 'Consumer'],
  [2400, 2799, 'Materials'],
  [2800, 2829, 'Materials'],
  [2830, 2836, 'Health Care'],
  [2837, 2899, 'Materials'],
  [2900, 2999, 'Energy'],
  [3000, 3299, 'Materials'],
  [3300, 3399, 'Materials'],
  [3400, 3569, 'Industrials'],
  [3570, 3579, 'Technology'],
  [3580, 3599, 'Industrials'],
  [3600, 3669, 'Industrials'],
  [3670, 3679, 'Technology'],
  [3680, 3699, 'Industrials'],
  [3700, 3799, 'Industrials'],
  [3800, 3839, 'Industrials'],
  [3840, 3851, 'Health Care'],
  [3852, 3999, 'Consumer'],
  [4000, 4799, 'Industrials'],
  [4800, 4899, 'Communication'],
  [4900, 4949, 'Utilities'],
  [4950, 4999, 'Industrials'],
  [5000, 5199, 'Industrials'],
  [5200, 5999, 'Consumer'],
  [6000, 6499, 'Financials'],
  [6500, 6797, 'Real Estate'],
  [6798, 6798, 'Real Estate'],
  [6799, 6799, 'Financials'],
  [7000, 7369, 'Consumer'],
  [7370, 7379, 'Technology'],
  [7380, 7999, 'Consumer'],
  [8000, 8099, 'Health Care'],
  [8100, 8999, 'Industrials'],
];

/** Broad sector derived from SIC. This is NOT GICS; it is a documented approximation. */
export function sicToSector(sic: string | null): string | null {
  if (!sic) return null;
  const n = Number(sic);
  for (const [a, b, s] of SIC_SECTOR) if (n >= a && n <= b) return s;
  return null;
}

export class NasdaqTraderUniverse implements UniverseProvider {
  readonly id = 'nasdaqtrader+sec';
  constructor(
    private readonly http: HttpClient,
    private readonly sec: SecProvider | null,
    private readonly existingIds: Map<string, string>,
    private readonly sicByCik: (cik: string) => Promise<{ sic: string | null; fye: string | null; name: string; country: string | null } | null>,
  ) {}

  async listUniverse(): Promise<{ records: UniverseRecord[]; issues: ProviderIssue[] }> {
    const issues: ProviderIssue[] = [];
    const [a, b] = await Promise.all([
      this.http.getText('https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt'),
      this.http.getText('https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt'),
    ]);
    const rows = [...parseNasdaqListed(a), ...parseOtherListed(b)].filter((r) => r.symbol && !r.testIssue);
    let tickers: Map<string, { cik: string; name: string }> = new Map();
    if (this.sec) {
      try {
        tickers = new Map((await this.sec.tickerMap()).map((t) => [t.ticker.toUpperCase(), { cik: t.cik, name: t.name }]));
      } catch (e) {
        issues.push({ provider: 'sec', scope: 'company_tickers', code: 'NETWORK', message: (e as Error).message });
      }
    } else issues.push({ provider: 'sec', scope: 'company_tickers', code: 'BLOCKED', message: 'SEC_USER_AGENT not set; no CIK mapping' });
    const today = new Date().toISOString().slice(0, 10);
    const records: UniverseRecord[] = [];
    for (const r of rows) {
      const { type, shareClass } = classifySecurity(r.name, r.etf);
      const sym = r.symbol.replace('.', '-').toUpperCase();
      const t = tickers.get(sym) ?? tickers.get(r.symbol.toUpperCase());
      const instrument_id = this.existingIds.get(sym) ?? `INS-${(hashString(`${sym}|${r.exchange}|${today}`) % 1e8).toString().padStart(8, '0')}`;
      let issuer = null;
      let sector: string | null = null;
      if (t && type !== 'ETF') {
        const meta = await this.sicByCik(t.cik).catch(() => null);
        issuer = {
          issuer_id: `CIK-${t.cik}`,
          cik: t.cik,
          legal_name: meta?.name || t.name,
          sic: meta?.sic ?? null,
          fiscal_year_end: meta?.fye ?? null,
          country: meta?.country ?? null,
          is_foreign_filer: type === 'ADR',
        };
        sector = sicToSector(issuer.sic);
      }
      const instrument: Instrument = {
        instrument_id,
        issuer_id: issuer?.issuer_id ?? null,
        symbol: sym,
        share_class: shareClass,
        currency: 'USD',
        exchange: r.exchange,
        type: type === 'COMMON' && issuer?.sic === '6798' ? 'REIT' : type,
        inception: null,
        inactive_date: null,
        name: r.name,
      };
      records.push({
        instrument,
        issuer,
        symbolHistory: [{ instrument_id, symbol: sym, valid_from: today, valid_to: null, known_at: new Date().toISOString() }],
        sector,
        sectorSource: sector ? 'SIC-derived (not GICS)' : 'unknown',
      });
    }
    return { records, issues };
  }
}
