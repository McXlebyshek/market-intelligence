import type { Bar, CorporateAction, Fact, Filing, Instrument, Issuer, MacroObservation, Quote, SymbolHistoryRow } from '../core/types.js';

export interface UniverseRecord {
  instrument: Instrument;
  issuer: Issuer | null;
  symbolHistory: SymbolHistoryRow[];
  sector: string | null;
  sectorSource: string;
}

export interface ProviderIssue {
  provider: string;
  scope: string; // symbol/series/cik
  code: 'NOT_ENTITLED' | 'NOT_FOUND' | 'RATE_LIMIT' | 'SERVER' | 'NETWORK' | 'INVALID_PAYLOAD' | 'BLOCKED' | 'OTHER';
  message: string;
}

export interface BarsResult {
  bars: Map<string, Bar[]>; // keyed by symbol
  issues: ProviderIssue[];
}

/** Corporate action keyed by symbol (sync layer maps to instrument_id). */
export type SymbolAction = Omit<CorporateAction, 'instrument_id'> & { symbol: string; new_symbol?: string };

export interface StreamResult {
  quotes: Map<string, Quote>;
  messages: number;
  trades: number;
  dropped_out_of_order: number;
  duplicates: number;
  errors: string[];
  seconds: number;
}

export interface MarketDataProvider {
  readonly id: string;
  readonly feed: string;
  /** Raw, unadjusted daily bars in [from, to]. */
  getDailyBars(symbols: string[], from: string, to: string): Promise<BarsResult>;
  getCorporateActions(symbols: string[], from: string, to: string): Promise<{ actions: SymbolAction[]; issues: ProviderIssue[] }>;
  getSnapshots(symbols: string[]): Promise<{ quotes: Map<string, Quote>; issues: ProviderIssue[] }>;
  stream?(symbols: string[], seconds: number): Promise<StreamResult>;
}

export interface UniverseProvider {
  readonly id: string;
  listUniverse(): Promise<{ records: UniverseRecord[]; issues: ProviderIssue[] }>;
}

export interface FundamentalsProvider {
  readonly id: string;
  getCompanyFacts(cik: string): Promise<{ facts: Fact[]; filings: Filing[] } | null>;
}

export interface MacroProvider {
  readonly id: string;
  getSeries(seriesId: string, from: string): Promise<MacroObservation[]>;
}

export const MACRO_SERIES: { id: string; label: string; units: string; frequency: 'D' | 'M' | 'Q'; transform: 'level' | 'yoy' }[] = [
  { id: 'DFF', label: 'Effective Fed Funds Rate', units: 'percent', frequency: 'D', transform: 'level' },
  { id: 'DGS2', label: '2Y Treasury yield', units: 'percent', frequency: 'D', transform: 'level' },
  { id: 'DGS10', label: '10Y Treasury yield', units: 'percent', frequency: 'D', transform: 'level' },
  { id: 'T10Y2Y', label: '10Y-2Y spread', units: 'percentage points', frequency: 'D', transform: 'level' },
  { id: 'CPIAUCSL', label: 'CPI (index) -> YoY', units: 'index 1982-84=100', frequency: 'M', transform: 'yoy' },
  { id: 'PCEPI', label: 'PCE price index -> YoY', units: 'index 2017=100', frequency: 'M', transform: 'yoy' },
  { id: 'UNRATE', label: 'Unemployment rate', units: 'percent', frequency: 'M', transform: 'level' },
  { id: 'PAYEMS', label: 'Nonfarm payrolls', units: 'thousands of persons', frequency: 'M', transform: 'level' },
  { id: 'INDPRO', label: 'Industrial production -> YoY', units: 'index 2017=100', frequency: 'M', transform: 'yoy' },
  { id: 'GDPC1', label: 'Real GDP (quarterly, SAAR level) -> YoY', units: 'billions of chained 2017 USD', frequency: 'Q', transform: 'yoy' },
  { id: 'BAMLH0A0HYM2', label: 'HY OAS credit spread (check license)', units: 'percent', frequency: 'D', transform: 'level' },
  { id: 'VIXCLS', label: 'VIX close', units: 'index', frequency: 'D', transform: 'level' },
];
