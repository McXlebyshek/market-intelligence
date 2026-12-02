/**
 * Deterministic SYNTHETIC market used for offline demo and tests.
 * All tickers, companies and numbers are fictional. Never use for real decisions.
 *
 * The dataset intentionally contains edge cases: split, symbol change, delisting, IPOs, penny stock,
 * illiquid stock, dual share classes, preferred/warrant/unit, ADR, REIT, bank, pre-revenue biotech,
 * missing fundamentals, stale bars, YTD-only cash-flow facts, a 10-K/A restatement and a CPI revision.
 */
import { addDays, isTradingDay, nextSession, sessionsBetween } from '../core/calendar.js';
import { gaussian, hashString, rng } from '../core/math.js';
import type { Bar, CorporateAction, Fact, Instrument, InstrumentType, Issuer, MacroObservation } from '../core/types.js';

export const FIXTURE_START = '2020-11-30';
export const FIXTURE_END = '2026-11-30';
/** Synthetic "now" used for fixture quotes: after the close of FIXTURE_END. */
export const FIXTURE_NOW = '2026-11-30T22:00:00.000Z';

type Profile =
  | 'etf'
  | 'leader'
  | 'breakout_box'
  | 'vcp'
  | 'pullback'
  | 'emerging'
  | 'turnaround'
  | 'deteriorating'
  | 'overheated'
  | 'spike_up'
  | 'spike_down'
  | 'flat'
  | 'random';

interface Spec {
  symbol: string;
  name: string;
  sector: string;
  sic: string | null;
  type: InstrumentType;
  profile: Profile;
  price0: number; // starting price
  dollarVol: number; // typical daily dollar volume
  shares: number; // shares outstanding (millions)
  revenue0: number; // quarterly revenue at start (USD millions), 0 = pre-revenue
  revGrowthQ: number; // quarterly revenue growth
  margin0: number; // net margin start
  marginDelta: number; // net margin change per quarter
  exchange?: string;
  ipo?: number; // sessions before end
  delistedAgo?: number; // sessions before end
  staleSessions?: number;
  noFundamentals?: boolean;
  issuerKey?: string; // share classes share an issuer
  shareClass?: string;
  foreign?: boolean;
  fyEnd?: string; // MMDD
  dividendQ?: number;
}

const S = (s: Partial<Spec> & Pick<Spec, 'symbol' | 'name' | 'sector' | 'profile'>): Spec => ({
  sic: '7372',
  type: 'COMMON',
  price0: 40,
  dollarVol: 40e6,
  shares: 120,
  revenue0: 300,
  revGrowthQ: 0.02,
  margin0: 0.1,
  marginDelta: 0,
  ...s,
});

export const SPECS: Spec[] = [
  // Benchmarks / ETFs (fictional)
  S({ symbol: 'XMKT', name: 'Synthetic Broad Market ETF', sector: 'ETF', type: 'ETF', profile: 'etf', price0: 360, dollarVol: 2e10, sic: null, exchange: 'ARCA' }),
  S({ symbol: 'XNDQ', name: 'Synthetic Growth 100 ETF', sector: 'ETF', type: 'ETF', profile: 'etf', price0: 290, dollarVol: 1e10, sic: null, exchange: 'NASDAQ' }),
  S({ symbol: 'XSML', name: 'Synthetic Small Cap ETF', sector: 'ETF', type: 'ETF', profile: 'etf', price0: 180, dollarVol: 4e9, sic: null, exchange: 'ARCA' }),
  S({ symbol: 'XEQW', name: 'Synthetic Equal Weight ETF', sector: 'ETF', type: 'ETF', profile: 'etf', price0: 130, dollarVol: 8e8, sic: null, exchange: 'ARCA' }),
  S({ symbol: 'XTEC', name: 'Synthetic Technology Sector ETF', sector: 'ETF:Technology', type: 'ETF', profile: 'etf', price0: 125, dollarVol: 2e9, sic: null, exchange: 'ARCA' }),
  S({ symbol: 'XENR', name: 'Synthetic Energy Sector ETF', sector: 'ETF:Energy', type: 'ETF', profile: 'etf', price0: 40, dollarVol: 1e9, sic: null, exchange: 'ARCA' }),
  S({ symbol: 'XFIN', name: 'Synthetic Financials Sector ETF', sector: 'ETF:Financials', type: 'ETF', profile: 'etf', price0: 28, dollarVol: 1e9, sic: null, exchange: 'ARCA' }),
  S({ symbol: 'XHLT', name: 'Synthetic Health Care Sector ETF', sector: 'ETF:Health Care', type: 'ETF', profile: 'etf', price0: 110, dollarVol: 8e8, sic: null, exchange: 'ARCA' }),
  S({ symbol: 'XIND', name: 'Synthetic Industrials Sector ETF', sector: 'ETF:Industrials', type: 'ETF', profile: 'etf', price0: 88, dollarVol: 7e8, sic: null, exchange: 'ARCA' }),
  // Technology
  S({ symbol: 'NOVA', name: 'Novaline Software Inc', sector: 'Technology', profile: 'leader', price0: 60, revenue0: 500, revGrowthQ: 0.06, margin0: 0.12, marginDelta: 0.004, shares: 300, dollarVol: 4e8 }),
  S({ symbol: 'BOXR', name: 'Boxridge Systems Corp', sector: 'Technology', profile: 'breakout_box', price0: 25, revenue0: 220, revGrowthQ: 0.05, margin0: 0.08, marginDelta: 0.003, shares: 150, dollarVol: 9e7 }),
  S({ symbol: 'VCPX', name: 'Vecta Photonics Inc', sector: 'Technology', sic: '3674', profile: 'vcp', price0: 30, revenue0: 180, revGrowthQ: 0.045, margin0: 0.1, marginDelta: 0.002, shares: 110, dollarVol: 6e7 }),
  S({ symbol: 'QBIT', name: 'Qubitron Devices Inc', sector: 'Technology', sic: '3674', profile: 'overheated', price0: 12, revenue0: 40, revGrowthQ: 0.03, margin0: -0.05, marginDelta: 0.002, shares: 200, dollarVol: 2e8 }),
  S({ symbol: 'CLDW', name: 'Cloudweave Inc', sector: 'Technology', profile: 'pullback', price0: 50, revenue0: 350, revGrowthQ: 0.04, margin0: 0.15, shares: 180, dollarVol: 1.5e8 }),
  S({ symbol: 'DTLK', name: 'Datalake Analytics Corp', sector: 'Technology', profile: 'deteriorating', price0: 70, revenue0: 400, revGrowthQ: -0.01, margin0: 0.12, marginDelta: -0.006, shares: 140, dollarVol: 8e7 }),
  S({ symbol: 'SNSR', name: 'Sensorium Technologies', sector: 'Technology', sic: '3674', profile: 'emerging', price0: 18, revenue0: 90, revGrowthQ: 0.07, margin0: 0.02, marginDelta: 0.004, shares: 90, dollarVol: 3e7 }),
  S({ symbol: 'PXLT', name: 'Pixelate Media Software', sector: 'Technology', profile: 'random', price0: 22, revenue0: 120, shares: 80, dollarVol: 2e7 }),
  S({ symbol: 'DUOA', name: 'Duoform Holdings Class A', sector: 'Technology', profile: 'leader', price0: 95, revenue0: 2000, revGrowthQ: 0.03, margin0: 0.2, shares: 1200, issuerKey: 'DUO', shareClass: 'A', dollarVol: 1e9 }),
  S({ symbol: 'DUOB', name: 'Duoform Holdings Class C', sector: 'Technology', profile: 'leader', price0: 94, revenue0: 2000, revGrowthQ: 0.03, margin0: 0.2, shares: 1200, issuerKey: 'DUO', shareClass: 'C', dollarVol: 8e8 }),
  S({ symbol: 'NEWT', name: 'Newtide Networks Inc', sector: 'Technology', profile: 'random', price0: 33, revenue0: 160, shares: 100, dollarVol: 3e7 }),
  S({ symbol: 'SPLT', name: 'Splitwell Semiconductor', sector: 'Technology', sic: '3674', profile: 'leader', price0: 120, revenue0: 260, revGrowthQ: 0.04, margin0: 0.14, shares: 60, dollarVol: 1.2e8 }),
  // Industrials / grid theme
  S({ symbol: 'GRDX', name: 'Gridex Transformer Works', sector: 'Industrials', sic: '3612', profile: 'leader', price0: 35, revenue0: 300, revGrowthQ: 0.05, margin0: 0.07, marginDelta: 0.003, shares: 130, dollarVol: 1.1e8 }),
  S({ symbol: 'COOL', name: 'Coolant Thermal Systems', sector: 'Industrials', sic: '3585', profile: 'spike_up', price0: 28, revenue0: 150, revGrowthQ: 0.04, margin0: 0.06, marginDelta: 0.002, shares: 95, dollarVol: 5e7 }),
  S({ symbol: 'RAIL', name: 'Railhaven Logistics', sector: 'Industrials', sic: '4011', profile: 'flat', price0: 45, revenue0: 700, revGrowthQ: 0.005, margin0: 0.09, shares: 210, dollarVol: 7e7 }),
  S({ symbol: 'AERO', name: 'Aerolith Components', sector: 'Industrials', sic: '3728', profile: 'turnaround', price0: 20, revenue0: 250, revGrowthQ: 0.01, margin0: -0.04, marginDelta: 0.006, shares: 120, dollarVol: 4e7 }),
  S({ symbol: 'WIRE', name: 'Wireline Cable Co', sector: 'Industrials', sic: '3357', profile: 'vcp', price0: 26, revenue0: 210, revGrowthQ: 0.03, margin0: 0.08, shares: 85, dollarVol: 3e7 }),
  // Energy
  S({ symbol: 'PETR', name: 'Petrorange Energy', sector: 'Energy', sic: '1311', profile: 'random', price0: 30, revenue0: 900, revGrowthQ: 0.0, margin0: 0.12, shares: 400, dollarVol: 1.5e8, dividendQ: 0.3 }),
  S({ symbol: 'SOLR', name: 'Solaris Grid Power', sector: 'Energy', sic: '4911', profile: 'emerging', price0: 15, revenue0: 120, revGrowthQ: 0.05, margin0: 0.03, marginDelta: 0.003, shares: 160, dollarVol: 4e7 }),
  S({ symbol: 'DRLX', name: 'Drillex Services', sector: 'Energy', sic: '1381', profile: 'spike_down', price0: 22, revenue0: 300, revGrowthQ: -0.005, margin0: 0.05, shares: 140, dollarVol: 5e7 }),
  S({ symbol: 'GASC', name: 'Gascade Midstream', sector: 'Energy', sic: '4922', profile: 'flat', price0: 40, revenue0: 500, revGrowthQ: 0.005, margin0: 0.15, shares: 250, dollarVol: 6e7, dividendQ: 0.6 }),
  // Financials
  S({ symbol: 'BANK', name: 'Bancorp Meridian', sector: 'Financials', sic: '6022', profile: 'random', price0: 55, revenue0: 800, revGrowthQ: 0.01, margin0: 0.25, shares: 300, dollarVol: 1e8, dividendQ: 0.5 }),
  S({ symbol: 'INSR', name: 'Insurant Mutual Holdings', sector: 'Financials', sic: '6331', profile: 'leader', price0: 80, revenue0: 1200, revGrowthQ: 0.02, margin0: 0.1, shares: 150, dollarVol: 9e7 }),
  S({ symbol: 'RLTY', name: 'Realty Pillar Trust', sector: 'Real Estate', sic: '6798', type: 'REIT', profile: 'flat', price0: 60, revenue0: 200, revGrowthQ: 0.01, margin0: 0.3, shares: 100, dollarVol: 4e7, dividendQ: 0.9 }),
  // Health care
  S({ symbol: 'BIOX', name: 'Bioxis Therapeutics', sector: 'Health Care', sic: '2834', profile: 'spike_up', price0: 14, revenue0: 0, revGrowthQ: 0, margin0: 0, shares: 70, dollarVol: 3e7 }),
  S({ symbol: 'MEDI', name: 'Medicore Devices', sector: 'Health Care', sic: '3841', profile: 'pullback', price0: 75, revenue0: 600, revGrowthQ: 0.025, margin0: 0.14, shares: 170, dollarVol: 1e8 }),
  S({ symbol: 'GENO', name: 'Genomark Diagnostics', sector: 'Health Care', sic: '8071', profile: 'deteriorating', price0: 48, revenue0: 220, revGrowthQ: -0.02, margin0: 0.05, marginDelta: -0.008, shares: 90, dollarVol: 3e7 }),
  S({ symbol: 'ADRX', name: 'Adriatic Pharma ADR', sector: 'Health Care', sic: '2834', type: 'ADR', profile: 'random', price0: 38, revenue0: 900, margin0: 0.18, shares: 500, dollarVol: 5e7, foreign: true }),
  // Consumer
  S({ symbol: 'SHOP2', name: 'Shopora Retail Group', sector: 'Consumer', sic: '5331', profile: 'random', price0: 65, revenue0: 3000, revGrowthQ: 0.01, margin0: 0.04, shares: 260, dollarVol: 1e8 }),
  S({ symbol: 'BRWD', name: 'Brewood Beverages', sector: 'Consumer', sic: '2086', profile: 'flat', price0: 52, revenue0: 700, revGrowthQ: 0.008, margin0: 0.11, shares: 200, dollarVol: 5e7, fyEnd: '0630' }),
  // Edge cases
  S({ symbol: 'IPOA', name: 'Ipoalpha AI Infrastructure', sector: 'Technology', profile: 'emerging', ipo: 100, price0: 24, revenue0: 80, revGrowthQ: 0.1, margin0: -0.1, marginDelta: 0.01, shares: 140, dollarVol: 1.2e8 }),
  S({ symbol: 'IPOB', name: 'Ipobeta Robotics', sector: 'Industrials', sic: '3569', profile: 'random', ipo: 30, price0: 18, revenue0: 30, revGrowthQ: 0.1, margin0: -0.2, shares: 60, dollarVol: 4e7 }),
  S({ symbol: 'PENY', name: 'Pennyway Mining', sector: 'Materials', sic: '1040', profile: 'random', price0: 3.2, revenue0: 20, margin0: -0.1, shares: 300, dollarVol: 6e6 }),
  S({ symbol: 'THIN', name: 'Thinly Traded Instruments', sector: 'Industrials', sic: '3829', profile: 'random', price0: 42, revenue0: 60, margin0: 0.08, shares: 20, dollarVol: 8e5 }),
  S({ symbol: 'SMAL', name: 'Smallworth Components', sector: 'Industrials', sic: '3679', profile: 'leader', price0: 14, revenue0: 25, revGrowthQ: 0.04, margin0: 0.06, shares: 9, dollarVol: 6e6 }),
  S({ symbol: 'NOFN', name: 'Nofin Holdings', sector: 'Consumer', sic: null, profile: 'random', price0: 19, shares: 50, dollarVol: 2e7, noFundamentals: true }),
  S({ symbol: 'STAL', name: 'Stalemate Mining Corp', sector: 'Materials', sic: '1000', profile: 'random', price0: 16, revenue0: 50, shares: 80, dollarVol: 1.5e7, staleSessions: 12 }),
  S({ symbol: 'GONE', name: 'Gonewell Retail (delisted)', sector: 'Consumer', sic: '5651', profile: 'deteriorating', price0: 30, revenue0: 400, revGrowthQ: -0.03, margin0: -0.02, marginDelta: -0.005, shares: 100, dollarVol: 2e7, delistedAgo: 250 }),
  S({ symbol: 'NOVAP', name: 'Novaline Software 6.5% Series A Preferred', sector: 'Technology', type: 'PREFERRED', profile: 'flat', price0: 25, dollarVol: 2e6, issuerKey: 'NOVA', noFundamentals: true }),
  S({ symbol: 'IPOAW', name: 'Ipoalpha AI Infrastructure Warrant', sector: 'Technology', type: 'WARRANT', profile: 'random', ipo: 100, price0: 3, dollarVol: 2e6, issuerKey: 'IPOA', noFundamentals: true }),
  S({ symbol: 'SPCU', name: 'Spacecap Acquisition Corp Unit', sector: 'Financials', sic: '6770', type: 'UNIT', profile: 'flat', price0: 10, dollarVol: 1e6, noFundamentals: true }),
];

export interface FixtureDataset {
  issuers: Issuer[];
  instruments: Instrument[];
  symbolHistory: { instrument_id: string; symbol: string; valid_from: string; valid_to: string | null; known_at: string }[];
  bars: Map<string, Bar[]>; // instrument_id -> raw bars
  actions: CorporateAction[];
  facts: Map<string, Fact[]>; // cik -> facts
  macro: MacroObservation[];
  sectorOf: Map<string, string>; // issuer_id -> sector label
}

const SECTOR_DRIFT: Record<string, number> = {
  Technology: 0.0003,
  Industrials: 0.0002,
  Energy: -0.0001,
  Financials: 0.0001,
  'Real Estate': -0.0001,
  'Health Care': 0.0,
  Consumer: 0.0,
  Materials: -0.0001,
};

function profileDrift(p: Profile, i: number, n: number): number {
  const fromEnd = n - i;
  switch (p) {
    case 'leader':
      return 0.0011;
    case 'breakout_box':
    case 'vcp':
      return fromEnd > 120 ? 0.0012 : 0.0002;
    case 'pullback':
      return fromEnd > 12 ? 0.0012 : -0.006;
    case 'emerging':
      return fromEnd > 70 ? -0.0001 : 0.0035;
    case 'turnaround':
      return fromEnd > 130 ? -0.0006 : 0.0025;
    case 'deteriorating':
      return fromEnd > 180 ? 0.0004 : -0.0025;
    case 'overheated':
      return fromEnd > 60 ? 0.0005 : 0.01;
    default:
      return 0;
  }
}

function genMarket(sessions: string[]): number[] {
  const r = rng(42);
  return sessions.map((d) => {
    const y = d.slice(0, 4);
    const drift = y === '2022' ? -0.0009 : 0.00055;
    return drift + 0.0105 * gaussian(r);
  });
}

function genSector(sessions: string[], sector: string): number[] {
  const r = rng(hashString('sector:' + sector));
  const drift = SECTOR_DRIFT[sector] ?? 0;
  return sessions.map(() => drift + 0.006 * gaussian(r));
}

/** Build OHLCV bars from a close path, deterministic per symbol. */
function buildBars(
  spec: Spec,
  sessions: string[],
  closes: number[],
  volMult: number[],
  forceOpen: (number | null)[] = [],
): Bar[] {
  const r = rng(hashString('ohlc:' + spec.symbol));
  const bars: Bar[] = [];
  for (let i = 0; i < sessions.length; i++) {
    const c = closes[i]!;
    const prev = i > 0 ? closes[i - 1]! : c;
    const open = forceOpen[i] ?? prev * (1 + 0.003 * gaussian(r));
    const hi = Math.max(open, c) * (1 + Math.abs(gaussian(r)) * 0.006);
    const lo = Math.min(open, c) * (1 - Math.abs(gaussian(r)) * 0.006);
    const shares = (spec.dollarVol / c) * Math.exp(0.25 * gaussian(r)) * (volMult[i] ?? 1);
    bars.push({
      date: sessions[i]!,
      open: round4(open),
      high: round4(hi),
      low: round4(lo),
      close: round4(c),
      volume: Math.max(100, Math.round(shares)),
    });
  }
  return bars;
}

function round4(x: number): number {
  return Math.round(x * 10000) / 10000;
}

function genPrices(spec: Spec, sessions: string[], market: number[], sectorF: Map<string, number[]>): Bar[] {
  const n = sessions.length;
  const r = rng(hashString('px:' + spec.symbol));
  const sec = spec.type === 'ETF' ? null : (sectorF.get(spec.sector) ?? null);
  const beta = spec.type === 'ETF' ? 1 : 0.8 + 0.6 * r();
  const idioVol = spec.type === 'ETF' ? 0.002 : 0.013;
  const closes: number[] = [];
  const volMult = new Array<number>(n).fill(1);
  const forceOpen: (number | null)[] = new Array(n).fill(null);
  let p = spec.price0;
  for (let i = 0; i < n; i++) {
    let ret = beta * market[i]! + (sec ? sec[i]! : 0) + profileDrift(spec.profile, i, n) + idioVol * gaussian(r);
    if (spec.type === 'ETF' && spec.sector.startsWith('ETF:')) {
      const s = sectorF.get(spec.sector.slice(4));
      ret = market[i]! + (s ? s[i]! : 0) + idioVol * gaussian(r);
    }
    if (spec.symbol === 'XNDQ') ret += 0.0002;
    if (spec.symbol === 'XSML') ret = 1.15 * market[i]! - 0.0001 + 0.004 * gaussian(r);
    p = p * (1 + ret);
    closes.push(Math.max(0.5, p));
  }
  shapeProfile(spec, closes, volMult, forceOpen);
  return buildBars(spec, sessions, closes, volMult, forceOpen);
}

/** Overwrite the tail of the series with explicit structures. */
function shapeProfile(spec: Spec, closes: number[], volMult: number[], forceOpen: (number | null)[]): void {
  const n = closes.length;
  const r = rng(hashString('shape:' + spec.symbol));
  if (spec.profile === 'breakout_box') {
    // Rally into a ceiling, ~28-session box with depth ~12%, breakout on the final session with volume.
    const start = n - 30;
    const top = closes[start - 1]! * 1.08;
    for (let i = start - 10; i < start; i++) closes[i] = closes[start - 11]! + ((top - closes[start - 11]!) * (i - start + 11)) / 11;
    closes[start] = top;
    for (let i = start + 1; i < n - 1; i++) {
      const k = i - start;
      // quick drop to the floor (~11% below the ceiling), then a range that holds above the floor
      closes[i] = k <= 5 ? top * (1 - 0.022 * k) : top * (0.935 + 0.025 * Math.sin(k) - 0.004 * r());
      volMult[i] = 0.7;
    }
    closes[n - 1] = top * 1.045;
    forceOpen[n - 1] = top * 0.995;
    volMult[n - 1] = 2.6;
  } else if (spec.profile === 'vcp') {
    // Three contractions: 18%, 10%, 5% with drying volume; close just under pivot.
    const pivot = closes[n - 91]! * 1.1;
    const legs: [number, number][] = [
      [0.18, 30],
      [0.1, 25],
      [0.05, 20],
    ];
    let i = n - 90;
    for (let li = 0; li < legs.length; li++) {
      const [depth, len] = legs[li]!;
      const half = Math.floor(len / 2);
      for (let k = 0; k < len && i < n; k++, i++) {
        const frac = k < half ? k / half : (len - k) / (len - half);
        closes[i] = pivot * (0.985 - depth * frac);
        volMult[i] = Math.max(0.35, 1 - 0.2 * (li + 1));
      }
    }
    for (; i < n; i++) {
      closes[i] = pivot * (0.97 + 0.01 * r());
      volMult[i] = i >= n - 5 ? 0.3 : 0.6; // volume dries up into the pivot
    }
  } else if (spec.profile === 'spike_up') {
    closes[n - 1] = closes[n - 2]! * 1.09;
    forceOpen[n - 1] = closes[n - 2]! * 1.07;
    volMult[n - 1] = 3.8;
  } else if (spec.profile === 'spike_down') {
    closes[n - 1] = closes[n - 2]! * 0.91;
    forceOpen[n - 1] = closes[n - 2]! * 0.92;
    volMult[n - 1] = 4.2;
  } else if (spec.profile === 'pullback') {
    for (let i = n - 12; i < n - 1; i++) volMult[i] = 0.65;
    closes[n - 1] = closes[n - 2]! * 1.025;
    volMult[n - 1] = 1.3;
  }
}

function makeIssuerId(key: string): string {
  return `ISS-${key}`;
}

function makeInstrumentId(sym: string): string {
  return `INS-${(hashString('instrument:' + sym) % 1e8).toString().padStart(8, '0')}`;
}

function fakeCik(key: string): string {
  return String(9000000 + (hashString('cik:' + key) % 999999)).padStart(10, '0');
}

/** Quarter end dates for an issuer's fiscal calendar. */
function fiscalQuarterEnds(fyEnd: string, fromYear: number, toYear: number): { fy: number; fp: string; end: string; start: string }[] {
  const out: { fy: number; fp: string; end: string; start: string }[] = [];
  const endMonth = Number(fyEnd.slice(0, 2));
  for (let fy = fromYear; fy <= toYear; fy++) {
    for (let q = 1; q <= 4; q++) {
      const m = ((endMonth - 12 + q * 3 + 11) % 12) + 1;
      const yr = fy - (m > endMonth ? 1 : 0);
      const end = new Date(Date.UTC(yr, m, 0)).toISOString().slice(0, 10);
      const sm = new Date(Date.UTC(yr, m - 3, 1)).toISOString().slice(0, 10);
      out.push({ fy, fp: `Q${q}`, end, start: sm });
    }
  }
  return out;
}

function genFacts(spec: Spec, cik: string, ipoDate: string | null): Fact[] {
  const facts: Fact[] = [];
  if (spec.noFundamentals) return facts;
  const r = rng(hashString('fund:' + spec.symbol));
  const fyEnd = spec.fyEnd ?? '1231';
  const quarters = fiscalQuarterEnds(fyEnd, 2019, 2026).filter((q) => q.end <= '2026-09-30');
  let rev = spec.revenue0 * 1e6;
  let margin = spec.margin0;
  let shares = spec.shares * 1e6;
  const rows: { fy: number; fp: string; start: string; end: string; rev: number; gp: number; op: number; ni: number; cfo: number; capex: number; sh: number; cash: number; debt: number; eq: number }[] = [];
  for (const q of quarters) {
    rev = spec.revenue0 === 0 ? 0 : rev * (1 + spec.revGrowthQ + 0.015 * gaussian(r));
    margin += spec.marginDelta + 0.004 * gaussian(r);
    shares *= 1 + 0.002 + (spec.profile === 'overheated' ? 0.02 : 0);
    const ni = spec.revenue0 === 0 ? -(15e6 + 3e6 * r()) : rev * margin;
    const gp = rev * (0.45 + 0.05 * r());
    const op = spec.revenue0 === 0 ? ni * 1.05 : rev * (margin + 0.04);
    const cfo = spec.revenue0 === 0 ? ni * 0.9 : ni * 1.2 + rev * 0.02;
    const capex = rev * 0.06 + 1e6;
    rows.push({ ...q, rev, gp, op, ni, cfo, capex, sh: shares, cash: rev * 0.8 + 50e6, debt: rev * 1.1, eq: rev * 3 });
  }
  let accSeq = 0;
  const accn = (form: string, end: string) =>
    `${cik.slice(-7)}-${end.slice(2, 4)}-${String(++accSeq).padStart(6, '0')}${form === '10-K/A' ? 'A' : ''}`;
  const push = (tag: string, unit: string, start: string | null, end: string, value: number, a: string, fy: number, fp: string, form: string, filed: string, taxonomy = 'us-gaap') =>
    facts.push({ cik, taxonomy, tag, unit, start, end, value: Math.round(value * 100) / 100, accession: a, fy, fp, form, filed, frame: null });
  const revTag = spec.sector === 'Financials' ? 'Revenues' : 'RevenueFromContractWithCustomerExcludingAssessedTax';
  // group rows by fiscal year
  const byFy = new Map<number, typeof rows>();
  for (const row of rows) byFy.set(row.fy, [...(byFy.get(row.fy) ?? []), row]);
  for (const [fy, qs] of byFy) {
    for (const q of qs) {
      if (ipoDate && q.end < addDays(ipoDate, -400)) continue; // young companies have short history
      const isQ4 = q.fp === 'Q4';
      const form = isQ4 ? '10-K' : '10-Q';
      const filed = addDays(q.end, isQ4 ? 60 : 40);
      if (filed > '2026-11-30') continue;
      const a = accn(form, q.end);
      const idx = Number(q.fp.slice(1));
      const ytd = qs.slice(0, idx);
      const fyStart = qs[0]!.start;
      const sum = (k: 'rev' | 'gp' | 'op' | 'ni' | 'cfo' | 'capex') => ytd.reduce((s, x) => s + x[k], 0);
      const fpLabel = isQ4 ? 'FY' : q.fp;
      if (!isQ4) {
        // 10-Q: discrete 3-month income statement facts, YTD for Q2/Q3, YTD-only cash flow.
        push(revTag, 'USD', q.start, q.end, q.rev, a, fy, fpLabel, form, filed);
        push('GrossProfit', 'USD', q.start, q.end, q.gp, a, fy, fpLabel, form, filed);
        push('OperatingIncomeLoss', 'USD', q.start, q.end, q.op, a, fy, fpLabel, form, filed);
        push('NetIncomeLoss', 'USD', q.start, q.end, q.ni, a, fy, fpLabel, form, filed);
        push('EarningsPerShareDiluted', 'USD/shares', q.start, q.end, q.ni / q.sh, a, fy, fpLabel, form, filed);
        push('WeightedAverageNumberOfDilutedSharesOutstanding', 'shares', q.start, q.end, q.sh, a, fy, fpLabel, form, filed);
        if (idx > 1) {
          push(revTag, 'USD', fyStart, q.end, sum('rev'), a, fy, fpLabel, form, filed);
          push('NetIncomeLoss', 'USD', fyStart, q.end, sum('ni'), a, fy, fpLabel, form, filed);
        }
        push('NetCashProvidedByUsedInOperatingActivities', 'USD', fyStart, q.end, sum('cfo'), a, fy, fpLabel, form, filed);
        push('PaymentsToAcquirePropertyPlantAndEquipment', 'USD', fyStart, q.end, sum('capex'), a, fy, fpLabel, form, filed);
      } else {
        // 10-K: annual durations only (Q4 must be derived as FY - Q1..Q3).
        const fyVal = (k: 'rev' | 'gp' | 'op' | 'ni' | 'cfo' | 'capex') => qs.reduce((s, x) => s + x[k], 0);
        if (qs.length !== 4) continue;
        push(revTag, 'USD', fyStart, q.end, fyVal('rev'), a, fy, 'FY', form, filed);
        push('GrossProfit', 'USD', fyStart, q.end, fyVal('gp'), a, fy, 'FY', form, filed);
        push('OperatingIncomeLoss', 'USD', fyStart, q.end, fyVal('op'), a, fy, 'FY', form, filed);
        push('NetIncomeLoss', 'USD', fyStart, q.end, fyVal('ni'), a, fy, 'FY', form, filed);
        const avgSh = qs.reduce((s, x) => s + x.sh, 0) / 4;
        push('EarningsPerShareDiluted', 'USD/shares', fyStart, q.end, fyVal('ni') / avgSh, a, fy, 'FY', form, filed);
        push('NetCashProvidedByUsedInOperatingActivities', 'USD', fyStart, q.end, fyVal('cfo'), a, fy, 'FY', form, filed);
        push('PaymentsToAcquirePropertyPlantAndEquipment', 'USD', fyStart, q.end, fyVal('capex'), a, fy, 'FY', form, filed);
        // Restatement: NOVA FY2024 revenue restated down 3% in a 10-K/A filed ~5 months later.
        if (spec.symbol === 'NOVA' && fy === 2024) {
          const filedA = addDays(filed, 150);
          push(revTag, 'USD', fyStart, q.end, fyVal('rev') * 0.97, accn('10-K/A', q.end), fy, 'FY', '10-K/A', filedA);
        }
      }
      // Balance sheet instants and cover-page shares
      push('CashAndCashEquivalentsAtCarryingValue', 'USD', null, q.end, q.cash, a, fy, fpLabel, form, filed);
      push('LongTermDebt', 'USD', null, q.end, q.debt, a, fy, fpLabel, form, filed);
      push('StockholdersEquity', 'USD', null, q.end, q.eq, a, fy, fpLabel, form, filed);
      push('EntityCommonStockSharesOutstanding', 'shares', null, addDays(filed, -5), q.sh, a, fy, fpLabel, form, filed, 'dei');
    }
  }
  return facts;
}

function genMacro(): MacroObservation[] {
  const out: MacroObservation[] = [];
  const r = rng(7);
  const monthly = ['CPIAUCSL', 'PCEPI', 'UNRATE', 'PAYEMS', 'INDPRO'];
  const base: Record<string, number> = { CPIAUCSL: 262, PCEPI: 113, UNRATE: 6.7, PAYEMS: 142600, INDPRO: 99 };
  for (const s of monthly) {
    let v = base[s]!;
    for (let y = 2020; y <= 2026; y++) {
      for (let m = 1; m <= 12; m++) {
        const d = `${y}-${String(m).padStart(2, '0')}-01`;
        if (d < '2020-11-01' || d > '2026-10-01') continue;
        if (s === 'CPIAUCSL' || s === 'PCEPI') v *= 1 + (y === 2022 ? 0.007 : 0.0025) + 0.001 * gaussian(r);
        else if (s === 'UNRATE') v = Math.max(3.4, v - 0.05 + 0.08 * gaussian(r));
        else if (s === 'PAYEMS') v += 250 + 80 * gaussian(r);
        else v *= 1 + 0.001 + 0.004 * gaussian(r);
        const release = addDays(d, 42);
        out.push({ series_id: s, observation_date: d, realtime_start: release, value: Math.round(v * 1000) / 1000, source: 'fixture' });
        if (s === 'CPIAUCSL' && d === '2026-06-01') {
          // later revision vintage
          out.push({ series_id: s, observation_date: d, realtime_start: addDays(release, 30), value: Math.round(v * 1.002 * 1000) / 1000, source: 'fixture' });
        }
      }
    }
  }
  const daily: Record<string, [number, number]> = {
    DFF: [0.09, 0.0],
    DGS2: [0.15, 0.0],
    DGS10: [0.85, 0.0],
    VIXCLS: [21, 0],
    BAMLH0A0HYM2: [4.5, 0],
  };
  const sessions = sessionsBetween(FIXTURE_START, FIXTURE_END);
  const vals: Record<string, number> = Object.fromEntries(Object.entries(daily).map(([k, v]) => [k, v[0]]));
  for (const d of sessions) {
    const y = Number(d.slice(0, 4));
    const policy = y <= 2021 ? 0.08 : y === 2022 ? 0.08 + ((Number(d.slice(5, 7)) - 1) / 11) * 4.2 : y <= 2024 ? 5.33 : 4.3;
    vals.DFF = policy;
    vals.DGS2 = Math.max(0.1, policy + 0.2 + 0.05 * gaussian(r) + (vals.DGS2! - policy - 0.2) * 0.9);
    vals.DGS10 = Math.max(0.5, vals.DGS10! + 0.004 + 0.04 * gaussian(r) - (vals.DGS10! - 4) * 0.003);
    vals.VIXCLS = Math.max(10, vals.VIXCLS! + 0.3 * gaussian(r) - (vals.VIXCLS! - 18) * 0.05 + (y === 2022 ? 0.1 : 0));
    vals.BAMLH0A0HYM2 = Math.max(2.5, vals.BAMLH0A0HYM2! + 0.03 * gaussian(r) - (vals.BAMLH0A0HYM2! - 3.8) * 0.02);
    const rel = nextSession(d);
    for (const k of Object.keys(daily)) out.push({ series_id: k, observation_date: d, realtime_start: rel, value: Math.round(vals[k]! * 100) / 100, source: 'fixture' });
    out.push({ series_id: 'T10Y2Y', observation_date: d, realtime_start: rel, value: Math.round((vals.DGS10! - vals.DGS2!) * 100) / 100, source: 'fixture' });
  }
  let gdp = 19000;
  for (let y = 2020; y <= 2026; y++)
    for (const m of ['01', '04', '07', '10']) {
      const d = `${y}-${m}-01`;
      if (d < '2020-10-01' || d > '2026-07-01') continue;
      gdp *= 1 + 0.005 + 0.004 * gaussian(r);
      out.push({ series_id: 'GDPC1', observation_date: d, realtime_start: addDays(d, 120), value: Math.round(gdp * 10) / 10, source: 'fixture' });
    }
  return out;
}

let cached: FixtureDataset | null = null;

export function generateFixtures(): FixtureDataset {
  if (cached) return cached;
  const sessions = sessionsBetween(FIXTURE_START, FIXTURE_END);
  const market = genMarket(sessions);
  const sectors = new Set(SPECS.map((s) => s.sector).filter((s) => !s.startsWith('ETF')));
  const sectorF = new Map<string, number[]>();
  for (const s of sectors) sectorF.set(s, genSector(sessions, s));
  const issuers = new Map<string, Issuer>();
  const instruments: Instrument[] = [];
  const bars = new Map<string, Bar[]>();
  const actions: CorporateAction[] = [];
  const facts = new Map<string, Fact[]>();
  const symbolHistory: FixtureDataset['symbolHistory'] = [];
  const sectorOf = new Map<string, string>();
  const knownAt = (d: string) => `${d}T21:00:00.000Z`;

  for (const spec of SPECS) {
    const issuerKey = spec.issuerKey ?? spec.symbol;
    const instrument_id = makeInstrumentId(spec.symbol);
    let issuer_id: string | null = null;
    if (spec.type !== 'ETF') {
      issuer_id = makeIssuerId(issuerKey);
      if (!issuers.has(issuer_id)) {
        const cik = spec.symbol === 'NOFN' ? null : fakeCik(issuerKey);
        issuers.set(issuer_id, {
          issuer_id,
          cik,
          legal_name: spec.name.replace(/ Class [A-Z]$/, '').replace(/ 6\.5% Series A Preferred| Warrant/, ''),
          sic: spec.sic,
          fiscal_year_end: spec.fyEnd ?? '1231',
          country: spec.foreign ? 'IT' : 'US',
          is_foreign_filer: !!spec.foreign,
        });
        sectorOf.set(issuer_id, spec.sector);
      }
    }
    let px = genPrices(spec, sessions, market, sectorF);
    if (spec.ipo) px = px.slice(px.length - spec.ipo);
    if (spec.delistedAgo) px = px.slice(0, px.length - spec.delistedAgo);
    if (spec.staleSessions) px = px.slice(0, px.length - spec.staleSessions);
    const inception = px[0]?.date ?? null;
    const inactive = spec.delistedAgo ? (px[px.length - 1]?.date ?? null) : null;
    // Split: SPLT 2-for-1 effective 200 sessions before end. Raw prices before ex-date are double.
    if (spec.symbol === 'SPLT') {
      const ex = sessions[sessions.length - 200]!;
      px = px.map((b) => (b.date < ex ? { ...b, open: b.open * 2, high: b.high * 2, low: b.low * 2, close: b.close * 2, volume: Math.round(b.volume / 2) } : b));
      actions.push({ instrument_id, type: 'SPLIT', effective_date: ex, announced_at: knownAt(addDays(ex, -30)), factor: 2, cash: null, source: 'fixture', available_at: knownAt(addDays(ex, -30)), details: '2-for-1 forward split' });
    }
    if (spec.dividendQ) {
      for (let i = 40; i < px.length; i += 63) {
        const ex = px[i]!.date;
        actions.push({ instrument_id, type: 'CASH_DIVIDEND', effective_date: ex, announced_at: knownAt(addDays(ex, -20)), factor: null, cash: spec.dividendQ, source: 'fixture', available_at: knownAt(addDays(ex, -20)), details: 'quarterly dividend' });
      }
    }
    if (spec.symbol === 'NEWT') {
      const change = sessions[sessions.length - 300]!;
      symbolHistory.push({ instrument_id, symbol: 'OLDT', valid_from: inception!, valid_to: addDays(change, -1), known_at: knownAt(inception!) });
      symbolHistory.push({ instrument_id, symbol: 'NEWT', valid_from: change, valid_to: null, known_at: knownAt(addDays(change, -10)) });
      actions.push({ instrument_id, type: 'SYMBOL_CHANGE', effective_date: change, announced_at: knownAt(addDays(change, -10)), factor: null, cash: null, source: 'fixture', available_at: knownAt(addDays(change, -10)), details: 'OLDT -> NEWT' });
    } else {
      symbolHistory.push({ instrument_id, symbol: spec.symbol, valid_from: inception!, valid_to: inactive, known_at: knownAt(inception!) });
    }
    if (inactive) {
      actions.push({ instrument_id, type: 'DELISTING', effective_date: nextSession(inactive), announced_at: knownAt(addDays(inactive, -14)), factor: null, cash: null, source: 'fixture', available_at: knownAt(addDays(inactive, -14)), details: 'delisted (synthetic)' });
    }
    instruments.push({
      instrument_id,
      issuer_id,
      symbol: spec.symbol,
      share_class: spec.shareClass ?? null,
      currency: 'USD',
      exchange: spec.exchange ?? (hashString(spec.symbol) % 2 ? 'NYSE' : 'NASDAQ'),
      type: spec.type,
      inception,
      inactive_date: inactive,
      name: spec.name,
    });
    bars.set(instrument_id, px);
    const iss = issuer_id ? issuers.get(issuer_id) : undefined;
    if (iss?.cik && !facts.has(iss.cik) && !spec.noFundamentals) facts.set(iss.cik, genFacts(spec, iss.cik, spec.ipo ? (inception ?? null) : null));
  }
  if (!isTradingDay(FIXTURE_END)) throw new Error('FIXTURE_END must be a session');
  cached = { issuers: [...issuers.values()], instruments, symbolHistory, bars, actions, facts, macro: genMacro(), sectorOf };
  return cached;
}
