import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DuckDBConnection, DuckDBInstance, type DuckDBValue } from '@duckdb/node-api';

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };
export type Row = Record<string, Json>;

/** Versioned, append-only migrations. Never edit an applied migration; add a new one. */
export const MIGRATIONS: { version: number; name: string; sql: string }[] = [
  {
    version: 1,
    name: 'core schema',
    sql: `
CREATE TABLE IF NOT EXISTS issuers (
  issuer_id VARCHAR PRIMARY KEY, cik VARCHAR, legal_name VARCHAR NOT NULL, sic VARCHAR,
  fiscal_year_end VARCHAR, country VARCHAR, is_foreign_filer BOOLEAN DEFAULT false);
CREATE TABLE IF NOT EXISTS instruments (
  instrument_id VARCHAR PRIMARY KEY, issuer_id VARCHAR, symbol VARCHAR NOT NULL, share_class VARCHAR,
  currency VARCHAR NOT NULL, exchange VARCHAR NOT NULL, type VARCHAR NOT NULL, inception DATE, inactive_date DATE, name VARCHAR);
CREATE TABLE IF NOT EXISTS symbol_history (
  instrument_id VARCHAR NOT NULL, symbol VARCHAR NOT NULL, valid_from DATE NOT NULL, valid_to DATE, known_at TIMESTAMP,
  PRIMARY KEY (instrument_id, symbol, valid_from));
CREATE TABLE IF NOT EXISTS universe_snapshots (
  as_of DATE NOT NULL, instrument_id VARCHAR NOT NULL, eligible BOOLEAN NOT NULL, branch VARCHAR,
  exclusion_reason VARCHAR, source VARCHAR, PRIMARY KEY (as_of, instrument_id));
CREATE TABLE IF NOT EXISTS bars (
  instrument_id VARCHAR NOT NULL, interval VARCHAR NOT NULL, session_date DATE NOT NULL, timestamp_utc TIMESTAMP,
  open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE, volume DOUBLE, adjustment VARCHAR NOT NULL,
  feed VARCHAR NOT NULL, provider VARCHAR NOT NULL, available_at TIMESTAMP NOT NULL, revision INTEGER NOT NULL,
  PRIMARY KEY (instrument_id, interval, session_date, feed, revision));
CREATE TABLE IF NOT EXISTS quotes (
  instrument_id VARCHAR NOT NULL, symbol VARCHAR, bid DOUBLE, ask DOUBLE, bid_size DOUBLE, ask_size DOUBLE,
  last_trade_price DOUBLE, last_trade_size DOUBLE, last_trade_at TIMESTAMP, quote_at TIMESTAMP, fetched_at TIMESTAMP NOT NULL,
  day_open DOUBLE, day_high DOUBLE, day_low DOUBLE, day_volume DOUBLE, prev_close DOUBLE,
  session VARCHAR, feed VARCHAR, provider VARCHAR, delay_note VARCHAR, halted BOOLEAN, run_id VARCHAR);
CREATE TABLE IF NOT EXISTS corporate_actions (
  instrument_id VARCHAR NOT NULL, type VARCHAR NOT NULL, effective_date DATE NOT NULL, announced_at TIMESTAMP,
  factor DOUBLE, cash DOUBLE, source VARCHAR, available_at TIMESTAMP NOT NULL, details VARCHAR,
  PRIMARY KEY (instrument_id, type, effective_date));
CREATE TABLE IF NOT EXISTS filings (
  cik VARCHAR NOT NULL, accession VARCHAR NOT NULL, form VARCHAR, period_end DATE, accepted_at TIMESTAMP,
  filed_date DATE, url VARCHAR, is_amendment BOOLEAN, PRIMARY KEY (cik, accession));
CREATE TABLE IF NOT EXISTS facts (
  cik VARCHAR NOT NULL, taxonomy VARCHAR NOT NULL, tag VARCHAR NOT NULL, unit VARCHAR NOT NULL, start DATE, "end" DATE NOT NULL,
  value DOUBLE NOT NULL, accession VARCHAR NOT NULL, fy INTEGER, fp VARCHAR, form VARCHAR, filed DATE NOT NULL, frame VARCHAR);
CREATE TABLE IF NOT EXISTS financial_periods (
  issuer_id VARCHAR NOT NULL, fiscal_year INTEGER, fiscal_period VARCHAR NOT NULL, period_start DATE, period_end DATE NOT NULL,
  metric VARCHAR NOT NULL, value DOUBLE NOT NULL, unit VARCHAR, lineage VARCHAR, accession VARCHAR NOT NULL, filed DATE NOT NULL,
  available_at DATE NOT NULL, quality VARCHAR,
  PRIMARY KEY (issuer_id, metric, fiscal_period, period_end, accession));
CREATE TABLE IF NOT EXISTS macro_observations (
  series_id VARCHAR NOT NULL, observation_date DATE NOT NULL, realtime_start DATE NOT NULL, value DOUBLE, source VARCHAR,
  PRIMARY KEY (series_id, observation_date, realtime_start));
CREATE TABLE IF NOT EXISTS classifications (
  issuer_id VARCHAR NOT NULL, group_id VARCHAR NOT NULL, weight DOUBLE, valid_from DATE NOT NULL, valid_to DATE,
  known_at TIMESTAMP, source VARCHAR, confidence VARCHAR, PRIMARY KEY (issuer_id, group_id, valid_from));
CREATE TABLE IF NOT EXISTS themes (
  theme_id VARCHAR PRIMARY KEY, name VARCHAR NOT NULL, payload JSON, status VARCHAR, valid_from DATE, created_at TIMESTAMP);
CREATE TABLE IF NOT EXISTS theme_links (
  theme_id VARCHAR NOT NULL, issuer_id VARCHAR NOT NULL, exposure_order INTEGER, exposure_type VARCHAR, evidence VARCHAR,
  evidence_date DATE, confidence VARCHAR, valid_from DATE NOT NULL, PRIMARY KEY (theme_id, issuer_id, valid_from));
CREATE TABLE IF NOT EXISTS features (
  instrument_id VARCHAR NOT NULL, as_of DATE NOT NULL, feature_version VARCHAR NOT NULL, "values" JSON,
  PRIMARY KEY (instrument_id, as_of, feature_version));
CREATE TABLE IF NOT EXISTS runs (
  run_id VARCHAR PRIMARY KEY, mode VARCHAR, report_type VARCHAR, config_hash VARCHAR, as_of DATE, created_at TIMESTAMP,
  status VARCHAR, coverage JSON, output_dir VARCHAR);
CREATE TABLE IF NOT EXISTS watchlist (
  symbol VARCHAR PRIMARY KEY, instrument_id VARCHAR, thesis_id VARCHAR, status VARCHAR, reason VARCHAR,
  created_at TIMESTAMP, review_due DATE);
CREATE TABLE IF NOT EXISTS theses (
  thesis_id VARCHAR NOT NULL, version INTEGER NOT NULL, position_id VARCHAR, payload JSON NOT NULL, created_at TIMESTAMP NOT NULL,
  PRIMARY KEY (thesis_id, version));
CREATE TABLE IF NOT EXISTS reviews (
  review_id VARCHAR PRIMARY KEY, thesis_id VARCHAR, position_id VARCHAR, source VARCHAR, payload JSON NOT NULL, created_at TIMESTAMP NOT NULL);
CREATE TABLE IF NOT EXISTS positions (
  position_id VARCHAR PRIMARY KEY, mode VARCHAR NOT NULL, symbol VARCHAR NOT NULL, instrument_id VARCHAR, thesis_id VARCHAR,
  strategy VARCHAR, created_at TIMESTAMP NOT NULL, passport JSON NOT NULL);
CREATE TABLE IF NOT EXISTS transactions (
  external_id VARCHAR PRIMARY KEY, position_id VARCHAR NOT NULL, side VARCHAR NOT NULL, qty VARCHAR NOT NULL, price VARCHAR NOT NULL,
  fees VARCHAR NOT NULL, effective_at TIMESTAMP NOT NULL, recorded_at TIMESTAMP NOT NULL, kind VARCHAR NOT NULL,
  reverses VARCHAR, note VARCHAR);
CREATE TABLE IF NOT EXISTS stop_events (
  external_id VARCHAR PRIMARY KEY, position_id VARCHAR NOT NULL, kind VARCHAR NOT NULL, stop_price VARCHAR,
  status VARCHAR NOT NULL, evidence VARCHAR, effective_at TIMESTAMP NOT NULL, recorded_at TIMESTAMP NOT NULL);
CREATE TABLE IF NOT EXISTS sync_state (key VARCHAR PRIMARY KEY, value VARCHAR, updated_at TIMESTAMP);
CREATE TABLE IF NOT EXISTS raw_cache (
  cache_key VARCHAR PRIMARY KEY, provider VARCHAR, endpoint VARCHAR, fetched_at TIMESTAMP, sha256 VARCHAR, path VARCHAR, bytes BIGINT);
CREATE TABLE IF NOT EXISTS provider_audit (
  provider VARCHAR NOT NULL, checked_at TIMESTAMP NOT NULL, capability VARCHAR NOT NULL, status VARCHAR NOT NULL, details VARCHAR);
`,
  },
];

export class Db {
  private constructor(
    readonly instance: DuckDBInstance,
    readonly conn: DuckDBConnection,
    readonly file: string,
    private readonly tmpDir: string,
  ) {}

  static async open(file: string): Promise<Db> {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    const instance = await DuckDBInstance.create(file);
    const conn = await instance.connect();
    const tmpDir = file === ':memory:' ? path.join(process.cwd(), '.tmp-duck') : path.join(path.dirname(file), 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const db = new Db(instance, conn, file, tmpDir);
    return db;
  }

  async migrate(): Promise<number[]> {
    await this.conn.run('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name VARCHAR, applied_at TIMESTAMP)');
    const done = new Set((await this.all('SELECT version FROM schema_migrations')).map((r) => Number(r.version)));
    const applied: number[] = [];
    for (const m of MIGRATIONS) {
      if (done.has(m.version)) continue;
      await this.conn.run('BEGIN TRANSACTION');
      try {
        await this.conn.run(m.sql);
        await this.conn.run('INSERT INTO schema_migrations VALUES ($1, $2, now())', [m.version, m.name]);
        await this.conn.run('COMMIT');
        applied.push(m.version);
      } catch (e) {
        await this.conn.run('ROLLBACK');
        throw e;
      }
    }
    return applied;
  }

  async schemaVersion(): Promise<number> {
    const r = await this.all('SELECT coalesce(max(version),0)::INTEGER AS v FROM schema_migrations');
    return Number(r[0]?.v ?? 0);
  }

  async run(sql: string, params: DuckDBValue[] = []): Promise<void> {
    await this.conn.run(sql, params);
  }

  async all(sql: string, params: DuckDBValue[] = []): Promise<Row[]> {
    const r = await this.conn.runAndReadAll(sql, params);
    return r.getRowObjectsJson() as Row[];
  }

  async one(sql: string, params: DuckDBValue[] = []): Promise<Row | undefined> {
    return (await this.all(sql, params))[0];
  }

  /**
   * Bulk insert objects via a temporary NDJSON file. `mode` controls conflict behaviour.
   * Column types must be provided so the DuckDB reader does not guess.
   */
  async insert(
    table: string,
    columns: Record<string, string>,
    rows: readonly Record<string, unknown>[],
    mode: 'insert' | 'replace' | 'ignore' = 'insert',
  ): Promise<number> {
    if (rows.length === 0) return 0;
    if (!/^[a-z_]+$/.test(table)) throw new Error(`bad table ${table}`);
    const cols = Object.keys(columns);
    const tmp = path.join(this.tmpDir, `ins-${crypto.randomBytes(6).toString('hex')}.ndjson`);
    const lines: string[] = [];
    for (const r of rows) {
      const o: Record<string, unknown> = {};
      for (const c of cols) {
        const v = r[c];
        o[c] = typeof v === 'number' && !Number.isFinite(v) ? null : v === undefined ? null : v;
      }
      lines.push(JSON.stringify(o));
    }
    fs.writeFileSync(tmp, lines.join('\n') + '\n');
    try {
      const colSpec = cols.map((c) => `'${c}': '${columns[c]}'`).join(', ');
      const verb = mode === 'replace' ? 'INSERT OR REPLACE INTO' : mode === 'ignore' ? 'INSERT OR IGNORE INTO' : 'INSERT INTO';
      const quoted = cols.map((c) => `"${c}"`).join(', ');
      await this.conn.run(
        `${verb} ${table} (${quoted}) SELECT ${quoted} FROM read_json('${tmp.replace(/\\/g, '/').replace(/'/g, "''")}', format='newline_delimited', columns={${colSpec}})`,
      );
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    return rows.length;
  }

  async getState(key: string): Promise<string | null> {
    const r = await this.one('SELECT value FROM sync_state WHERE key = $1', [key]);
    return (r?.value as string | undefined) ?? null;
  }

  async setState(key: string, value: string): Promise<void> {
    await this.run('INSERT OR REPLACE INTO sync_state VALUES ($1, $2, now())', [key, value]);
  }

  async checkpoint(): Promise<void> {
    if (this.file !== ':memory:') await this.conn.run('CHECKPOINT');
  }

  close(): void {
    this.conn.closeSync();
    this.instance.closeSync();
  }
}

/** Copy the database file into backups/ (call before migrations or ledger writes). */
export function backupDbFile(dbFile: string, backupsDir: string, label: string): string | null {
  if (!fs.existsSync(dbFile)) return null;
  fs.mkdirSync(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(backupsDir, `${path.basename(dbFile)}.${label}.${stamp}.bak`);
  fs.copyFileSync(dbFile, dest);
  const wal = `${dbFile}.wal`;
  if (fs.existsSync(wal)) fs.copyFileSync(wal, `${dest}.wal`);
  return dest;
}
