/** Shared domain types. Prices are USD unless stated. Dates are ISO strings. */

export type NullReason = 'MISSING' | 'STALE' | 'NOT_APPLICABLE' | 'NOT_ENTITLED' | 'INVALID' | 'INSUFFICIENT_HISTORY';

export type InstrumentType =
  | 'COMMON'
  | 'ADR'
  | 'REIT'
  | 'ETF'
  | 'PREFERRED'
  | 'WARRANT'
  | 'UNIT'
  | 'RIGHT'
  | 'FUND'
  | 'SPAC'
  | 'OTHER';

export interface Issuer {
  issuer_id: string;
  cik: string | null;
  legal_name: string;
  sic: string | null;
  fiscal_year_end: string | null; // MMDD
  country: string | null;
  is_foreign_filer: boolean;
}

export interface Instrument {
  instrument_id: string;
  issuer_id: string | null;
  symbol: string; // current symbol
  share_class: string | null;
  currency: string;
  exchange: string; // NYSE | NASDAQ | NYSE_AMERICAN | ARCA | BATS | OTC | ...
  type: InstrumentType;
  inception: string | null; // first session date
  inactive_date: string | null; // delisting date (last session)
  name: string;
}

export interface SymbolHistoryRow {
  instrument_id: string;
  symbol: string;
  valid_from: string;
  valid_to: string | null;
  known_at: string;
}

/** Raw (unadjusted) daily bar as delivered by a provider. */
export interface Bar {
  date: string; // exchange session date (America/New_York)
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface StoredBar extends Bar {
  instrument_id: string;
  interval: '1d';
  adjustment: 'raw';
  feed: string;
  provider: string;
  available_at: string; // UTC ISO timestamp
  revision: number;
}

export type CorporateActionType = 'SPLIT' | 'CASH_DIVIDEND' | 'SYMBOL_CHANGE' | 'DELISTING' | 'MERGER' | 'SPINOFF';

export interface CorporateAction {
  instrument_id: string;
  type: CorporateActionType;
  effective_date: string; // ex-date / effective session
  announced_at: string | null;
  /** For splits: new shares per old share (2 = 2-for-1, 0.1 = 1-for-10 reverse). */
  factor: number | null;
  cash: number | null;
  source: string;
  available_at: string;
  details: string | null;
}

export interface Quote {
  instrument_id: string;
  symbol: string;
  bid: number | null;
  ask: number | null;
  bid_size: number | null;
  ask_size: number | null;
  quote_at: string | null;
  last_trade_price: number | null;
  last_trade_size: number | null;
  last_trade_at: string | null;
  day_open: number | null;
  day_high: number | null;
  day_low: number | null;
  day_volume: number | null;
  prev_close: number | null;
  feed: string;
  provider: string;
  fetched_at: string;
  session: 'PRE' | 'REGULAR' | 'POST' | 'CLOSED' | 'UNKNOWN';
  delay_note: string | null;
  halted: boolean | null;
}

export interface MacroObservation {
  series_id: string;
  observation_date: string;
  realtime_start: string; // vintage/release date
  value: number | null;
  source: string;
}

export interface Filing {
  cik: string;
  accession: string;
  form: string;
  period_end: string | null;
  accepted_at: string | null;
  filed_date: string;
  url: string | null;
  is_amendment: boolean;
}

/** One XBRL fact as found in SEC companyfacts. */
export interface Fact {
  cik: string;
  taxonomy: string;
  tag: string;
  unit: string;
  start: string | null;
  end: string;
  value: number;
  accession: string;
  fy: number | null;
  fp: string | null;
  form: string;
  filed: string;
  frame: string | null;
}

export type Metric =
  | 'revenue'
  | 'gross_profit'
  | 'operating_income'
  | 'net_income'
  | 'eps_diluted'
  | 'cfo'
  | 'capex'
  | 'cash'
  | 'debt'
  | 'equity'
  | 'shares_outstanding'
  | 'diluted_shares_wavg'
  | 'interest_expense'
  | 'income_tax'
  | 'pretax_income';

export interface FinancialPeriod {
  issuer_id: string;
  fiscal_year: number;
  fiscal_period: 'Q1' | 'Q2' | 'Q3' | 'Q4' | 'FY' | 'INSTANT';
  period_start: string | null;
  period_end: string;
  metric: Metric;
  value: number;
  unit: string;
  lineage: string; // e.g. "us-gaap:Revenues 10-Q 0000-..; derived Q4=FY-Q1-Q2-Q3"
  accession: string;
  filed: string;
  available_at: string; // session date from which value may be used
  quality: 'REPORTED' | 'DERIVED' | 'RESTATED';
}

export interface Classification {
  issuer_id: string;
  group_id: string;
  weight: number;
  valid_from: string;
  valid_to: string | null;
  known_at: string;
  source: string;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
}

export type RunStatus = 'COMPLETE' | 'PARTIAL' | 'FAILED';
