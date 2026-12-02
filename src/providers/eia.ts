/** EIA Open Data v2 adapter (optional thematic energy series). Key goes in the URL per EIA docs; it is redacted in logs. */
import type { MacroObservation } from '../core/types.js';
import { HttpClient } from './http.js';

export class EiaProvider {
  readonly id = 'eia';
  constructor(
    private readonly http: HttpClient,
    private readonly apiKey: string,
  ) {
    if (!apiKey) throw new Error('EIA_API_KEY missing');
  }

  /**
   * Fetch a route like "petroleum/pri/spt" with facets, e.g. {series: ['RWTC']}, frequency 'daily'.
   * Values arrive as strings since API v2.1.6; converted here. Returns rows with realtime_start = fetch date
   * because EIA does not expose vintages (documented limitation for replay).
   */
  async getRoute(route: string, opts: { frequency: string; facets?: Record<string, string[]>; start?: string; seriesId: string }): Promise<MacroObservation[]> {
    if (!/^[a-z0-9/-]+$/i.test(route)) throw new Error('invalid EIA route');
    const out: MacroObservation[] = [];
    const today = new Date().toISOString().slice(0, 10);
    for (let offset = 0; offset < 1_000_000; offset += 5000) {
      const q = new URLSearchParams({ api_key: this.apiKey, frequency: opts.frequency, 'data[0]': 'value', offset: String(offset), length: '5000' });
      if (opts.start) q.set('start', opts.start);
      for (const [k, vals] of Object.entries(opts.facets ?? {})) vals.forEach((v) => q.append(`facets[${k}][]`, v));
      const j = await this.http.getJson<{ response?: { data?: { period: string; value: string | number | null }[]; total?: number | string } }>(
        `https://api.eia.gov/v2/${route}/data?${q}`,
      );
      const rows = j.response?.data ?? [];
      for (const r of rows) {
        const v = r.value === null || r.value === '' ? null : Number(r.value);
        out.push({ series_id: opts.seriesId, observation_date: normalizePeriod(r.period), realtime_start: today, value: v !== null && Number.isFinite(v) ? v : null, source: 'eia' });
      }
      if (rows.length < 5000) break;
    }
    return out;
  }
}

function normalizePeriod(p: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(p)) return p;
  if (/^\d{4}-\d{2}$/.test(p)) return `${p}-01`;
  if (/^\d{4}$/.test(p)) return `${p}-01-01`;
  return p;
}
