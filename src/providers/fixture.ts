import { FIXTURE_NOW, generateFixtures } from '../fixtures/generator.js';
import type { Quote } from '../core/types.js';
import { hashString, rng } from '../core/math.js';
import type {
  BarsResult,
  FundamentalsProvider,
  MacroProvider,
  MarketDataProvider,
  ProviderIssue,
  StreamResult,
  SymbolAction,
  UniverseProvider,
  UniverseRecord,
} from './types.js';

/** Offline provider backed by the deterministic synthetic dataset. Labelled feed "fixture" everywhere. */
export class FixtureProvider implements MarketDataProvider, UniverseProvider, FundamentalsProvider, MacroProvider {
  readonly id = 'fixture';
  readonly feed = 'fixture';
  private ds = generateFixtures();

  private idBySymbol(): Map<string, string> {
    const m = new Map<string, string>();
    for (const i of this.ds.instruments) m.set(i.symbol, i.instrument_id);
    return m;
  }

  async listUniverse(): Promise<{ records: UniverseRecord[]; issues: ProviderIssue[] }> {
    const iss = new Map(this.ds.issuers.map((i) => [i.issuer_id, i]));
    const records = this.ds.instruments.map((instrument) => ({
      instrument,
      issuer: instrument.issuer_id ? (iss.get(instrument.issuer_id) ?? null) : null,
      symbolHistory: this.ds.symbolHistory.filter((h) => h.instrument_id === instrument.instrument_id),
      sector: instrument.issuer_id ? (this.ds.sectorOf.get(instrument.issuer_id) ?? null) : null,
      sectorSource: 'fixture',
    }));
    return { records, issues: [] };
  }

  async getDailyBars(symbols: string[], from: string, to: string): Promise<BarsResult> {
    const ids = this.idBySymbol();
    const bars = new Map<string, import('../core/types.js').Bar[]>();
    const issues: ProviderIssue[] = [];
    for (const s of symbols) {
      const id = ids.get(s);
      if (!id) {
        issues.push({ provider: this.id, scope: s, code: 'NOT_FOUND', message: 'unknown fixture symbol' });
        continue;
      }
      bars.set(
        s,
        (this.ds.bars.get(id) ?? []).filter((b) => b.date >= from && b.date <= to),
      );
    }
    return { bars, issues };
  }

  async getCorporateActions(symbols: string[], from: string, to: string): Promise<{ actions: SymbolAction[]; issues: ProviderIssue[] }> {
    const sym = new Map(this.ds.instruments.map((i) => [i.instrument_id, i.symbol]));
    const want = new Set(symbols);
    const actions: SymbolAction[] = [];
    for (const a of this.ds.actions) {
      const s = sym.get(a.instrument_id)!;
      if (!want.has(s) || a.effective_date < from || a.effective_date > to) continue;
      const { instrument_id: _ignored, ...rest } = a;
      actions.push({ ...rest, symbol: s });
    }
    return { actions, issues: [] };
  }

  async getSnapshots(symbols: string[]): Promise<{ quotes: Map<string, Quote>; issues: ProviderIssue[] }> {
    const ids = this.idBySymbol();
    const quotes = new Map<string, Quote>();
    const issues: ProviderIssue[] = [];
    for (const s of symbols) {
      const id = ids.get(s);
      const bars = id ? this.ds.bars.get(id) : undefined;
      const last = bars?.[bars.length - 1];
      const prev = bars?.[bars.length - 2];
      if (!id || !last) {
        issues.push({ provider: this.id, scope: s, code: 'NOT_FOUND', message: 'no fixture data' });
        continue;
      }
      const r = rng(hashString('quote:' + s));
      const spread = last.close * (0.0004 + 0.002 * r());
      quotes.set(s, {
        instrument_id: id,
        symbol: s,
        bid: round2(last.close - spread / 2),
        ask: round2(last.close + spread / 2),
        bid_size: 100 * (1 + Math.floor(r() * 5)),
        ask_size: 100 * (1 + Math.floor(r() * 5)),
        quote_at: `${last.date}T21:00:00.000Z`,
        last_trade_price: last.close,
        last_trade_size: 100,
        last_trade_at: `${last.date}T20:59:59.000Z`,
        day_open: last.open,
        day_high: last.high,
        day_low: last.low,
        day_volume: last.volume,
        prev_close: prev?.close ?? null,
        feed: 'fixture',
        provider: this.id,
        fetched_at: FIXTURE_NOW,
        session: 'CLOSED',
        delay_note: 'SYNTHETIC fixture snapshot, not a market quote',
        halted: null,
      });
    }
    return { quotes, issues };
  }

  async stream(symbols: string[], seconds: number): Promise<StreamResult> {
    const { quotes } = await this.getSnapshots(symbols);
    return { quotes, messages: 0, trades: 0, dropped_out_of_order: 0, duplicates: 0, errors: ['fixture provider has no stream; returned snapshot'], seconds };
  }

  async getCompanyFacts(cik: string) {
    const facts = this.ds.facts.get(cik);
    if (!facts) return null;
    const filings = new Map<string, import('../core/types.js').Filing>();
    for (const f of facts)
      if (!filings.has(f.accession))
        filings.set(f.accession, {
          cik,
          accession: f.accession,
          form: f.form,
          period_end: f.end,
          accepted_at: null,
          filed_date: f.filed,
          url: null,
          is_amendment: f.form.endsWith('/A'),
        });
    return { facts, filings: [...filings.values()] };
  }

  async getSeries(seriesId: string, from: string) {
    return this.ds.macro.filter((o) => o.series_id === seriesId && o.observation_date >= from);
  }
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}
