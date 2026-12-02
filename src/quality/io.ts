import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Thrown for user/config errors; CLI maps to exit code 2. */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserError';
  }
}

const SECRET_KEYS = /(key|secret|token|password|passwd|authorization|account_number|iban|ssn)/i;

/** Redact secrets from arbitrary objects before writing to logs/reports. */
export function redact<T>(value: T, extraSecrets: string[] = []): T {
  const secrets = [
    ...extraSecrets,
    ...['ALPACA_API_KEY_ID', 'ALPACA_API_SECRET_KEY', 'FRED_API_KEY', 'EIA_API_KEY'].map((k) => process.env[k] ?? ''),
  ].filter((s) => s.length >= 6);
  const scrubStr = (s: string): string => {
    let out = s;
    for (const sec of secrets) out = out.split(sec).join('[REDACTED]');
    return out.replace(/([?&](api_key|apikey|key|token)=)[^&\s]+/gi, '$1[REDACTED]');
  };
  const walk = (v: unknown, k?: string): unknown => {
    if (k && SECRET_KEYS.test(k) && v !== null && v !== undefined && typeof v !== 'object' && typeof v !== 'boolean')
      return '[REDACTED]';
    if (typeof v === 'string') return scrubStr(v);
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === 'object') {
      const o: Record<string, unknown> = {};
      for (const [kk, vv] of Object.entries(v)) o[kk] = walk(vv, kk);
      return o;
    }
    return v;
  };
  return walk(value) as T;
}

/** JSON stringify that converts NaN/Infinity to null (never emits invalid JSON). */
export function safeJson(value: unknown, space = 2): string {
  return JSON.stringify(
    value,
    (_k, v) => {
      if (typeof v === 'number' && !Number.isFinite(v)) return null;
      if (typeof v === 'bigint') return v.toString();
      return v;
    },
    space,
  );
}

export type Cell = string | number | boolean | null | undefined;

/**
 * RFC4180 CSV. Numbers are written as-is (negative numbers preserved). Text cells starting with
 * = + - @ TAB CR are prefixed with a single quote to neutralise spreadsheet formula injection.
 */
export function toCsv(header: readonly string[], rows: readonly (readonly Cell[])[]): string {
  const esc = (c: Cell): string => {
    if (c === null || c === undefined) return '';
    if (typeof c === 'number') return Number.isFinite(c) ? String(c) : '';
    if (typeof c === 'boolean') return c ? 'true' : 'false';
    let s = c;
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const lines = [header.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))];
  return lines.join('\r\n') + '\r\n';
}

export function objectsToCsv(rows: readonly Record<string, Cell>[], header?: readonly string[]): string {
  const h = header ?? (rows[0] ? Object.keys(rows[0]) : []);
  return toCsv(
    h,
    rows.map((r) => h.map((k) => r[k])),
  );
}

/** Minimal RFC4180 parser (for imports and tests). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (q) {
      if (c === '"' && text[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') {
      row.push(cur);
      cur = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cur);
      rows.push(row);
      row = [];
      cur = '';
    } else cur += c;
  }
  if (cur.length || row.length) {
    row.push(cur);
    rows.push(row);
  }
  return rows;
}

export function sha256(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** Write via temp file + rename (atomic on the same volume). */
export function atomicWrite(file: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

/** Resolve a user-supplied path and refuse traversal outside the allowed roots. */
export function safeResolve(p: string, allowedRoots: string[]): string {
  const abs = path.resolve(p);
  const ok = allowedRoots.some((r) => {
    const rel = path.relative(path.resolve(r), abs);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
  if (!ok) throw new UserError(`Path outside allowed directories: ${p}`);
  return abs;
}

/** Read a JSON import file with a size cap. Content is data only; never evaluated. */
export function readJsonFile(p: string, allowedRoots: string[], maxBytes = 5_000_000): unknown {
  const abs = safeResolve(p, allowedRoots);
  if (!fs.existsSync(abs)) throw new UserError(`File not found: ${p}`);
  const st = fs.statSync(abs);
  if (!st.isFile()) throw new UserError(`Not a file: ${p}`);
  if (st.size > maxBytes) throw new UserError(`File too large (${st.size} bytes > ${maxBytes}): ${p}`);
  try {
    return JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (e) {
    throw new UserError(`Invalid JSON in ${p}: ${(e as Error).message}`);
  }
}

export interface LogEntry {
  ts: string;
  level: 'info' | 'warn' | 'error';
  run_id?: string;
  msg: string;
  [k: string]: unknown;
}

export class Logger {
  readonly entries: LogEntry[] = [];
  constructor(
    private runId?: string,
    private quiet = false,
  ) {}
  private log(level: LogEntry['level'], msg: string, extra: Record<string, unknown> = {}) {
    const e = redact({ ts: new Date().toISOString(), level, run_id: this.runId, msg, ...extra });
    this.entries.push(e);
    if (!this.quiet) {
      const line = `[${e.level}] ${e.msg}${Object.keys(extra).length ? ' ' + safeJson(redact(extra), 0) : ''}`;
      if (level === 'error') console.error(line);
      else console.error(line);
    }
  }
  info(msg: string, extra?: Record<string, unknown>) {
    this.log('info', msg, extra);
  }
  warn(msg: string, extra?: Record<string, unknown>) {
    this.log('warn', msg, extra);
  }
  error(msg: string, extra?: Record<string, unknown>) {
    this.log('error', msg, extra);
  }
}
