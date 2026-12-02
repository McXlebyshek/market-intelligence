import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { AlpacaProvider, parseAlpacaBar, snapshotToQuote } from '../../src/providers/alpaca.js';
import { FORBIDDEN_HOSTS, ALLOWED_HOSTS, HttpClient, HttpError, type FetchLike } from '../../src/providers/http.js';
import { parseCompanyFacts, parseSubmissions, readZipEntries, SecProvider } from '../../src/providers/sec.js';
import { parseFredObservations } from '../../src/providers/fred.js';
import { classifySecurity, parseNasdaqListed, parseOtherListed, sicToSector } from '../../src/providers/nasdaqtrader.js';

type Resp = { status: number; body?: unknown; headers?: Record<string, string>; throws?: Error };
function fakeFetch(script: Resp[], seen: string[] = []): FetchLike {
  let i = 0;
  return async (url) => {
    seen.push(url);
    const r = script[Math.min(i++, script.length - 1)]!;
    if (r.throws) throw r.throws;
    const buf = Buffer.from(typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {}));
    return { status: r.status, headers: { get: (n: string) => r.headers?.[n.toLowerCase()] ?? null }, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
  };
}
const sleeps: number[] = [];
const client = (f: FetchLike, extra: Partial<ConstructorParameters<typeof HttpClient>[0]> = {}) =>
  new HttpClient({ timeoutMs: 1000, maxRetries: 3, maxBytes: 1e6, requestsPerSecond: {}, fetchImpl: f, sleep: async (ms) => void sleeps.push(ms), random: () => 0.5, ...extra });

describe('HTTP client', () => {
  it('blocks non-allowlisted and trading hosts', async () => {
    for (const h of FORBIDDEN_HOSTS) expect(ALLOWED_HOSTS.has(h)).toBe(false);
    await expect(client(fakeFetch([{ status: 200 }])).getJson('https://api.alpaca.markets/v2/orders')).rejects.toThrow(/allowlist/);
    await expect(client(fakeFetch([{ status: 200 }])).getJson('http://data.sec.gov/x')).rejects.toThrow(/https/);
  });
  it('retries 429 honouring Retry-After, then succeeds', async () => {
    sleeps.length = 0;
    const c = client(fakeFetch([{ status: 429, headers: { 'retry-after': '2' } }, { status: 200, body: { ok: 1 } }]));
    expect(await c.getJson('https://data.sec.gov/x')).toEqual({ ok: 1 });
    expect(sleeps).toContain(2000);
    expect(c.stats.retries).toBe(1);
  });
  it('bounded retries on 500 then fails; 403 is not retried', async () => {
    const c = client(fakeFetch([{ status: 500 }]));
    await expect(c.getJson('https://data.sec.gov/x')).rejects.toMatchObject({ status: 500 });
    expect(c.stats.requests).toBe(4);
    const d = client(fakeFetch([{ status: 403 }]));
    await expect(d.getJson('https://data.sec.gov/x')).rejects.toMatchObject({ status: 403, retriable: false });
    expect(d.stats.requests).toBe(1);
  });
  it('network errors are retried; corrupt JSON is reported; size cap enforced', async () => {
    const c = client(fakeFetch([{ status: 0, throws: new Error('ECONNRESET') }, { status: 200, body: '{not json' }]));
    await expect(c.getJson('https://data.sec.gov/x')).rejects.toThrow(/Corrupt JSON/);
    const big = client(fakeFetch([{ status: 200, body: 'x'.repeat(2000) }]), { maxBytes: 100 });
    await expect(big.getText('https://data.sec.gov/x')).rejects.toThrow(/too large/);
  });
  it('timeout aborts', async () => {
    const hang: FetchLike = (_u, init) => new Promise((_r, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    const c = new HttpClient({ timeoutMs: 20, maxRetries: 0, maxBytes: 1e6, requestsPerSecond: {}, fetchImpl: hang });
    await expect(c.getJson('https://data.sec.gov/x')).rejects.toThrow(/Timeout/);
  });
  it('circuit breaker opens after consecutive failures', async () => {
    const c = client(fakeFetch([{ status: 503 }]), { maxRetries: 0, breakerThreshold: 2 });
    await expect(c.getJson('https://data.sec.gov/a')).rejects.toBeInstanceOf(HttpError);
    await expect(c.getJson('https://data.sec.gov/b')).rejects.toBeInstanceOf(HttpError);
    await expect(c.getJson('https://data.sec.gov/c')).rejects.toThrow(/Circuit open/);
  });
});

describe('Alpaca adapter contract (fixture payloads, not live)', () => {
  it('paginates bars, rejects invalid bars, maps session date in New York', async () => {
    const seen: string[] = [];
    const f = fakeFetch(
      [
        { status: 200, body: { bars: { AAA: [{ t: '2026-07-01T04:00:00Z', o: 10, h: 11, l: 9, c: 10.5, v: 100 }] }, next_page_token: 'p2' } },
        { status: 200, body: { bars: { AAA: [{ t: '2026-07-02T04:00:00Z', o: 10, h: 9, l: 11, c: 10.5, v: 100 }], BBB: [{ t: '2026-07-02T04:00:00Z', o: 5, h: 6, l: 4, c: 5, v: 7 }] }, next_page_token: null } },
      ],
      seen,
    );
    const a = new AlpacaProvider(client(f), 'k', 's', 'iex');
    const r = await a.getDailyBars(['AAA', 'BBB'], '2026-07-01', '2026-07-02');
    expect(r.bars.get('AAA')).toEqual([{ date: '2026-07-01', open: 10, high: 11, low: 9, close: 10.5, volume: 100 }]);
    expect(r.bars.get('BBB')!.length).toBe(1);
    expect(r.issues.some((i) => i.code === 'INVALID_PAYLOAD')).toBe(true);
    expect(seen[1]).toContain('page_token=p2');
    expect(seen[0]).toContain('adjustment=raw');
    expect(seen[0]).toContain('feed=iex');
  });
  it('403 becomes NOT_ENTITLED issue (never silently zero)', async () => {
    const a = new AlpacaProvider(client(fakeFetch([{ status: 403 }])), 'k', 's', 'sip');
    const r = await a.getDailyBars(['AAA'], '2026-07-01', '2026-07-02');
    expect(r.bars.size).toBe(0);
    expect(r.issues[0]).toMatchObject({ code: 'NOT_ENTITLED', scope: 'AAA' });
  });
  it('corporate actions mapping and snapshot parsing keeps trade and quote times separate', async () => {
    const a = new AlpacaProvider(
      client(fakeFetch([{ status: 200, body: { corporate_actions: { forward_splits: [{ symbol: 'AAA', new_rate: 4, old_rate: 1, ex_date: '2026-06-10' }], cash_dividends: [{ symbol: 'AAA', rate: 0.25, ex_date: '2026-05-01' }], name_changes: [{ old_symbol: 'OLD', new_symbol: 'NEW', process_date: '2026-03-01' }] } } }])),
      'k',
      's',
      'iex',
    );
    const ca = await a.getCorporateActions(['AAA'], '2026-01-01', '2026-12-31');
    expect(ca.actions.find((x) => x.type === 'SPLIT')!.factor).toBe(4);
    expect(ca.actions.find((x) => x.type === 'SYMBOL_CHANGE')).toMatchObject({ symbol: 'OLD', new_symbol: 'NEW' });
    const q = snapshotToQuote('AAA', { latestTrade: { t: '2026-07-01T15:00:00Z', p: 10 }, latestQuote: { t: '2026-07-01T15:00:05Z', bp: 9.99, ap: 10.01 }, prevDailyBar: { c: 9.5 } }, 'iex', '2026-07-01T15:00:10Z');
    expect(q.last_trade_at).not.toBe(q.quote_at);
    expect(q.delay_note).toMatch(/single venue/);
    expect(q.session).toBe('REGULAR');
    expect(parseAlpacaBar({ t: 'x', o: Number.NaN, h: 1, l: 1, c: 1, v: 1 })).toBeNull();
  });
  it('requires credentials', () => {
    expect(() => new AlpacaProvider(client(fakeFetch([])), '', '', 'iex')).toThrow(/credentials/);
  });
});

describe('SEC / FRED / Nasdaq Trader parsing', () => {
  it('companyfacts parsing skips malformed rows', () => {
    const r = parseCompanyFacts({ facts: { 'us-gaap': { Revenues: { units: { USD: [{ start: '2024-01-01', end: '2024-03-31', val: 10, accn: 'a', filed: '2024-05-01', form: '10-Q' }, { end: '2024-03-31', val: Number.NaN, accn: 'b', filed: 'x' } as never] } } } } }, '0000000001');
    expect(r.facts.length).toBe(1);
    expect(r.skipped).toBe(1);
  });
  it('submissions parsing builds filing URLs and amendment flags', () => {
    const s = parseSubmissions({ cik: 320193, name: 'X', sic: '3571', fiscalYearEnd: '0928', filings: { recent: { accessionNumber: ['0000320193-24-000001'], form: ['10-K/A'], filingDate: ['2024-11-01'], reportDate: ['2024-09-28'], acceptanceDateTime: ['2024-11-01T16:30:00.000Z'], primaryDocument: ['a.htm'] } } });
    expect(s.cik).toBe('0000320193');
    expect(s.filings[0]!.is_amendment).toBe(true);
    expect(s.filings[0]!.url).toBe('https://www.sec.gov/Archives/edgar/data/320193/000032019324000001/a.htm');
  });
  it('SEC requires an identifying User-Agent', () => {
    expect(() => new SecProvider(client(fakeFetch([])), 'anonymous')).toThrow(/USER_AGENT/);
  });
  it('FRED "." becomes null, vintages preserved', () => {
    expect(parseFredObservations('X', { observations: [{ date: '2020-01-01', value: '.', realtime_start: '2020-02-01' }, { date: '2020-01-01', value: '1.5', realtime_start: '2020-03-01' }] })).toEqual([
      { series_id: 'X', observation_date: '2020-01-01', realtime_start: '2020-02-01', value: null, source: 'fred' },
      { series_id: 'X', observation_date: '2020-01-01', realtime_start: '2020-03-01', value: 1.5, source: 'fred' },
    ]);
  });
  it('symbol directories and heuristic security types', () => {
    const n = parseNasdaqListed('Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares\nAAA|Alpha Inc. - Class A Common Stock|Q|N|N|100|N|N\nZZT|Test|Q|Y|N|100|N|N\nFile Creation Time: 1');
    expect(n).toEqual([
      { symbol: 'AAA', name: 'Alpha Inc. - Class A Common Stock', exchange: 'NASDAQ', etf: false, testIssue: false },
      { symbol: 'ZZT', name: 'Test', exchange: 'NASDAQ', etf: false, testIssue: true },
    ]);
    const o = parseOtherListed('ACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol\nBBB|Beta Corp Common Stock|N|BBB|N|100|N|BBB');
    expect(o[0]!.exchange).toBe('NYSE');
    expect(classifySecurity('Alpha Inc. - Class A Common Stock', false)).toEqual({ type: 'COMMON', shareClass: 'A' });
    expect(classifySecurity('Foo Corp Warrants', false).type).toBe('WARRANT');
    expect(classifySecurity('Foo 6.5% Series A Preferred Stock', false).type).toBe('PREFERRED');
    expect(classifySecurity('Bar Acquisition Corp Class A Ordinary Shares', false).type).toBe('SPAC');
    expect(classifySecurity('Baz plc American Depositary Shares', false).type).toBe('ADR');
    expect(sicToSector('7372')).toBe('Technology');
    expect(sicToSector('6022')).toBe('Financials');
    expect(sicToSector(null)).toBeNull();
  });
});

describe('bulk zip reader', () => {
  function makeZip(entries: { name: string; data: Buffer }[]): Buffer {
    const locals: Buffer[] = [];
    const central: Buffer[] = [];
    let offset = 0;
    for (const e of entries) {
      const comp = zlib.deflateRawSync(e.data);
      const name = Buffer.from(e.name);
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0);
      lh.writeUInt16LE(8, 8);
      lh.writeUInt32LE(comp.length, 18);
      lh.writeUInt32LE(e.data.length, 22);
      lh.writeUInt16LE(name.length, 26);
      locals.push(lh, name, comp);
      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(0x02014b50, 0);
      ch.writeUInt16LE(8, 10);
      ch.writeUInt32LE(comp.length, 20);
      ch.writeUInt32LE(e.data.length, 24);
      ch.writeUInt16LE(name.length, 28);
      ch.writeUInt32LE(offset, 42);
      central.push(ch, name);
      offset += 30 + name.length + comp.length;
    }
    const cd = Buffer.concat(central);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cd.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cd, eocd]);
  }
  it('reads entries, filters, skips traversal names, enforces size cap', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-'));
    const p = path.join(dir, 'a.zip');
    fs.writeFileSync(p, makeZip([{ name: 'CIK0000000001.json', data: Buffer.from('{"a":1}') }, { name: '../evil.json', data: Buffer.from('x') }, { name: 'other.txt', data: Buffer.from('y') }]));
    const got = [...readZipEntries(p, { filter: (n) => n.endsWith('.json') })];
    expect(got.map((g) => [g.name, g.data.toString()])).toEqual([['CIK0000000001.json', '{"a":1}']]);
    expect(() => [...readZipEntries(p, { maxEntryBytes: 3 })]).toThrow(/too large/);
    fs.writeFileSync(p, 'not a zip');
    expect(() => [...readZipEntries(p)]).toThrow(/Not a zip/);
  });
});

describe('network kill switch', () => {
  it('MI_FORBID_NETWORK=1 blocks the real fetch', async () => {
    const prev = process.env.MI_FORBID_NETWORK;
    process.env.MI_FORBID_NETWORK = '1';
    const c = new HttpClient({ timeoutMs: 1000, maxRetries: 0, maxBytes: 1e6, requestsPerSecond: {} });
    await expect(c.getJson('https://data.sec.gov/x')).rejects.toThrow(/Network disabled/);
    if (prev === undefined) delete process.env.MI_FORBID_NETWORK;
    else process.env.MI_FORBID_NETWORK = prev;
  });
});
