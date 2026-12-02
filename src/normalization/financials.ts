/**
 * XBRL facts -> point-in-time discrete fiscal periods.
 *
 * - Tag precedence per metric, unit validation (USD, USD/shares, shares); non-USD values are skipped (reported).
 * - Duration classification by length: ~3M quarter, ~6M/9M YTD, ~12M annual (53-week tolerant).
 * - Discrete quarters: direct 3M facts, else derived Q2 = 6M - Q1, Q3 = 9M - 6M (or 9M - Q1 - Q2), Q4 = FY - 9M
 *   (or FY - Q1 - Q2 - Q3), using only component versions filed on/before the deriving filing (PIT).
 * - Every version is kept (append-only). available_at = next session after the filed date (conservative).
 */
import { addDays, nextSession, parseDate } from '../core/calendar.js';
import type { Fact, FinancialPeriod, Metric } from '../core/types.js';

export const TAGS: Record<Metric, { tags: string[]; unit: string; kind: 'duration' | 'instant' }> = {
  revenue: {
    tags: [
      'us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax',
      'us-gaap:Revenues',
      'us-gaap:SalesRevenueNet',
      'us-gaap:RevenueFromContractWithCustomerIncludingAssessedTax',
      'ifrs-full:Revenue',
    ],
    unit: 'USD',
    kind: 'duration',
  },
  gross_profit: { tags: ['us-gaap:GrossProfit', 'ifrs-full:GrossProfit'], unit: 'USD', kind: 'duration' },
  operating_income: { tags: ['us-gaap:OperatingIncomeLoss', 'ifrs-full:ProfitLossFromOperatingActivities'], unit: 'USD', kind: 'duration' },
  net_income: { tags: ['us-gaap:NetIncomeLoss', 'us-gaap:ProfitLoss', 'ifrs-full:ProfitLoss'], unit: 'USD', kind: 'duration' },
  eps_diluted: { tags: ['us-gaap:EarningsPerShareDiluted', 'us-gaap:EarningsPerShareBasicAndDiluted', 'ifrs-full:DilutedEarningsLossPerShare'], unit: 'USD/shares', kind: 'duration' },
  cfo: { tags: ['us-gaap:NetCashProvidedByUsedInOperatingActivities', 'ifrs-full:CashFlowsFromUsedInOperatingActivities'], unit: 'USD', kind: 'duration' },
  capex: { tags: ['us-gaap:PaymentsToAcquirePropertyPlantAndEquipment', 'ifrs-full:PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities'], unit: 'USD', kind: 'duration' },
  interest_expense: { tags: ['us-gaap:InterestExpense'], unit: 'USD', kind: 'duration' },
  income_tax: { tags: ['us-gaap:IncomeTaxExpenseBenefit'], unit: 'USD', kind: 'duration' },
  pretax_income: { tags: ['us-gaap:IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest'], unit: 'USD', kind: 'duration' },
  diluted_shares_wavg: { tags: ['us-gaap:WeightedAverageNumberOfDilutedSharesOutstanding'], unit: 'shares', kind: 'duration' },
  cash: { tags: ['us-gaap:CashAndCashEquivalentsAtCarryingValue', 'us-gaap:CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents', 'ifrs-full:CashAndCashEquivalents'], unit: 'USD', kind: 'instant' },
  debt: { tags: ['us-gaap:LongTermDebt', 'us-gaap:LongTermDebtNoncurrent', 'us-gaap:DebtInstrumentCarryingAmount'], unit: 'USD', kind: 'instant' },
  equity: { tags: ['us-gaap:StockholdersEquity', 'ifrs-full:Equity'], unit: 'USD', kind: 'instant' },
  shares_outstanding: { tags: ['dei:EntityCommonStockSharesOutstanding', 'us-gaap:CommonStockSharesOutstanding'], unit: 'shares', kind: 'instant' },
};

/** Additive metrics may be derived by subtraction; EPS derivation is an approximation and flagged. */
const ADDITIVE: Set<Metric> = new Set(['revenue', 'gross_profit', 'operating_income', 'net_income', 'cfo', 'capex', 'interest_expense', 'income_tax', 'pretax_income']);

function days(a: string, b: string): number {
  return Math.round((parseDate(b).getTime() - parseDate(a).getTime()) / 86400000) + 1;
}

export function durationClass(start: string, end: string): 3 | 6 | 9 | 12 | null {
  const d = days(start, end);
  if (d >= 80 && d <= 100) return 3;
  if (d >= 170 && d <= 192) return 6;
  if (d >= 260 && d <= 285) return 9;
  if (d >= 350 && d <= 380) return 12;
  return null;
}

/** Fiscal quarter label from period end and fiscal-year-end month. Tolerant to 52/53-week calendars. */
export function fiscalLabel(end: string, fyeMonth: number): { fy: number; q: 1 | 2 | 3 | 4 } {
  const shifted = addDays(end, -15);
  const m = Number(shifted.slice(5, 7));
  const y = Number(shifted.slice(0, 4));
  const monthsAfter = (m - fyeMonth + 12) % 12; // 0 -> FY end month
  const q = (monthsAfter === 0 ? 4 : Math.round(monthsAfter / 3)) as 1 | 2 | 3 | 4;
  const fy = m <= fyeMonth ? y : y + 1;
  return { fy, q: Math.min(4, Math.max(1, q)) as 1 | 2 | 3 | 4 };
}

interface Version {
  value: number;
  accession: string;
  filed: string;
  form: string;
  tag: string;
}

export interface NormalizeReport {
  periods: FinancialPeriod[];
  skippedUnits: number;
  unclassifiedDurations: number;
  metricsCovered: Metric[];
}

export function normalizeFacts(issuerId: string, facts: Fact[], fiscalYearEnd: string | null): NormalizeReport {
  let skippedUnits = 0;
  let unclassified = 0;
  const periods: FinancialPeriod[] = [];
  const covered: Metric[] = [];
  // Infer FYE month from annual facts if not provided
  let fyeMonth = fiscalYearEnd ? Number(fiscalYearEnd.slice(0, 2)) : NaN;
  if (!Number.isFinite(fyeMonth) || fyeMonth < 1 || fyeMonth > 12) {
    const annual = facts.find((f) => f.start && durationClass(f.start, f.end) === 12);
    fyeMonth = annual ? Number(addDays(annual.end, -15).slice(5, 7)) : 12;
  }

  for (const metric of Object.keys(TAGS) as Metric[]) {
    const spec = TAGS[metric];
    // Per (start,end) pick the highest-precedence tag; keep all versions of that tag.
    const byPeriod = new Map<string, { start: string | null; end: string; versions: Version[]; rank: number }>();
    for (const f of facts) {
      const key = `${f.taxonomy}:${f.tag}`;
      const rank = spec.tags.indexOf(key);
      if (rank < 0) continue;
      if (f.unit !== spec.unit) {
        skippedUnits++;
        continue;
      }
      if (spec.kind === 'duration' && !f.start) continue;
      const pk = `${f.start ?? ''}|${f.end}`;
      const cur = byPeriod.get(pk);
      if (!cur || rank < cur.rank) byPeriod.set(pk, { start: f.start, end: f.end, versions: [], rank });
      const tgt = byPeriod.get(pk)!;
      if (tgt.rank === rank && !tgt.versions.some((v) => v.accession === f.accession && v.value === f.value))
        tgt.versions.push({ value: f.value, accession: f.accession, filed: f.filed, form: f.form, tag: key });
    }
    if (byPeriod.size === 0) continue;
    covered.push(metric);
    for (const p of byPeriod.values()) {
      p.versions.sort((a, b) => a.filed.localeCompare(b.filed) || a.accession.localeCompare(b.accession));
      // Later filings repeat comparatives; keep only versions whose value changed (true restatements).
      p.versions = p.versions.filter((v, i, arr) => i === 0 || v.value !== arr[i - 1]!.value);
    }

    if (spec.kind === 'instant') {
      for (const p of byPeriod.values()) {
        p.versions.forEach((v, i) =>
          periods.push({
            issuer_id: issuerId,
            fiscal_year: fiscalLabel(p.end, fyeMonth).fy,
            fiscal_period: 'INSTANT',
            period_start: null,
            period_end: p.end,
            metric,
            value: v.value,
            unit: spec.unit,
            lineage: `${v.tag} ${v.form} ${v.accession}`,
            accession: v.accession,
            filed: v.filed,
            available_at: nextSession(v.filed),
            quality: i > 0 ? 'RESTATED' : 'REPORTED',
          }),
        );
      }
      continue;
    }

    // Duration facts
    const all = [...byPeriod.values()];
    const asOfVersion = (start: string, end: string, filed: string): Version | null => {
      const p = byPeriod.get(`${start}|${end}`);
      if (!p) return null;
      let best: Version | null = null;
      for (const v of p.versions) if (v.filed <= filed) best = v;
      return best;
    };
    const findQuarter = (fyStart: string, n: 1 | 2 | 3, filed: string): Version | null => {
      // n-th discrete quarter starting at fyStart (3M duration with start in expected window)
      const candidates = all.filter((p) => p.start && durationClass(p.start, p.end) === 3);
      const target = addDays(fyStart, (n - 1) * 91);
      const c = candidates.find((p) => Math.abs(days(target, p.start!) - 1) <= 10);
      return c ? asOfVersion(c.start!, c.end, filed) : null;
    };
    const findYtd = (fyStart: string, months: 6 | 9, filed: string): Version | null => {
      const c = all.find((p) => p.start === fyStart && durationClass(p.start, p.end) === months);
      return c ? asOfVersion(c.start!, c.end, filed) : null;
    };

    for (const p of all) {
      const dc = durationClass(p.start!, p.end);
      if (dc === null) {
        unclassified++;
        continue;
      }
      const lab = fiscalLabel(p.end, fyeMonth);
      p.versions.forEach((v, vi) => {
        const base = {
          issuer_id: issuerId,
          fiscal_year: lab.fy,
          period_end: p.end,
          metric,
          unit: spec.unit,
          accession: v.accession,
          filed: v.filed,
          available_at: nextSession(v.filed),
        };
        if (dc === 3) {
          periods.push({ ...base, fiscal_period: `Q${lab.q}` as FinancialPeriod['fiscal_period'], period_start: p.start, value: v.value, lineage: `${v.tag} ${v.form} ${v.accession}`, quality: vi > 0 ? 'RESTATED' : 'REPORTED' });
          return;
        }
        if (dc === 12) {
          periods.push({ ...base, fiscal_period: 'FY', period_start: p.start, value: v.value, lineage: `${v.tag} ${v.form} ${v.accession}`, quality: vi > 0 ? 'RESTATED' : 'REPORTED' });
        }
        if (!ADDITIVE.has(metric) && metric !== 'eps_diluted') return;
        // Derive the discrete quarter ending at p.end from YTD/FY minus earlier pieces known at this filing.
        const fyStart = p.start!;
        let prior: number | null = null;
        let how = '';
        if (dc === 6) {
          const q1 = findQuarter(fyStart, 1, v.filed);
          if (q1) {
            prior = q1.value;
            how = `6M(${v.accession})-Q1(${q1.accession})`;
          }
        } else if (dc === 9) {
          const h1 = findYtd(fyStart, 6, v.filed);
          if (h1) {
            prior = h1.value;
            how = `9M(${v.accession})-6M(${h1.accession})`;
          } else {
            const q1 = findQuarter(fyStart, 1, v.filed);
            const q2 = findQuarter(fyStart, 2, v.filed);
            if (q1 && q2) {
              prior = q1.value + q2.value;
              how = `9M-Q1-Q2`;
            }
          }
        } else if (dc === 12) {
          const n9 = findYtd(fyStart, 9, v.filed);
          if (n9) {
            prior = n9.value;
            how = `FY(${v.accession})-9M(${n9.accession})`;
          } else {
            const q = [1, 2, 3].map((n) => findQuarter(fyStart, n as 1 | 2 | 3, v.filed));
            if (q.every(Boolean)) {
              prior = q.reduce((s, x) => s + x!.value, 0);
              how = 'FY-Q1-Q2-Q3';
            }
          }
        }
        if (prior === null) return;
        const qLabel = (`Q${dc === 12 ? 4 : dc === 9 ? 3 : 2}`) as FinancialPeriod['fiscal_period'];
        periods.push({
          ...base,
          fiscal_period: qLabel,
          period_start: null,
          value: v.value - prior,
          lineage: `DERIVED ${how}${metric === 'eps_diluted' ? ' (EPS subtraction is approximate: share counts differ)' : ''}`,
          quality: 'DERIVED',
        });
      });
    }
  }
  return { periods, skippedUnits, unclassifiedDurations: unclassified, metricsCovered: covered };
}

/**
 * Point-in-time view: for each (metric, fiscal_period, period_end) choose the latest version available on asOf.
 * Ties on availability prefer REPORTED over DERIVED.
 */
export function pitSelect(periods: FinancialPeriod[], asOf: string): FinancialPeriod[] {
  const best = new Map<string, FinancialPeriod>();
  const rank = (q: FinancialPeriod['quality']) => (q === 'DERIVED' ? 0 : 1);
  for (const p of periods) {
    if (p.available_at > asOf) continue;
    const k = `${p.metric}|${p.fiscal_period === 'FY' ? 'FY' : p.fiscal_period === 'INSTANT' ? 'I' : 'Q'}|${p.period_end}`;
    const cur = best.get(k);
    if (!cur || p.available_at > cur.available_at || (p.available_at === cur.available_at && rank(p.quality) > rank(cur.quality))) best.set(k, p);
  }
  return [...best.values()].sort((a, b) => a.period_end.localeCompare(b.period_end));
}
