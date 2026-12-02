/** FRED/ALFRED adapter: full real-time history so replay can use only vintages known at the time. */
import type { MacroObservation } from '../core/types.js';
import { HttpClient } from './http.js';
import type { MacroProvider } from './types.js';

export function parseFredObservations(seriesId: string, j: { observations?: { date: string; value: string; realtime_start: string }[] }): MacroObservation[] {
  return (j.observations ?? [])
    .filter((o) => typeof o.date === 'string' && typeof o.realtime_start === 'string')
    .map((o) => {
      const v = o.value === '.' ? null : Number(o.value);
      return { series_id: seriesId, observation_date: o.date, realtime_start: o.realtime_start, value: v !== null && Number.isFinite(v) ? v : null, source: 'fred' };
    });
}

export class FredProvider implements MacroProvider {
  readonly id = 'fred';
  constructor(
    private readonly http: HttpClient,
    private readonly apiKey: string,
  ) {
    if (!apiKey) throw new Error('FRED_API_KEY missing');
  }

  async getSeries(seriesId: string, from: string): Promise<MacroObservation[]> {
    const out: MacroObservation[] = [];
    let offset = 0;
    for (let page = 0; page < 100; page++) {
      const q = new URLSearchParams({
        series_id: seriesId,
        api_key: this.apiKey,
        file_type: 'json',
        observation_start: from,
        realtime_start: '1776-07-04',
        realtime_end: '9999-12-31',
        limit: '100000',
        offset: String(offset),
      });
      const j = await this.http.getJson<{ observations?: { date: string; value: string; realtime_start: string }[]; count?: number }>(
        `https://api.stlouisfed.org/fred/series/observations?${q}`,
      );
      const rows = parseFredObservations(seriesId, j);
      out.push(...rows);
      offset += rows.length;
      if (rows.length === 0 || offset >= (j.count ?? 0)) break;
    }
    return out;
  }
}
