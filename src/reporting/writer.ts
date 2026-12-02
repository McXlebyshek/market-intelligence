import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, objectsToCsv, redact, safeJson, sha256, type Cell } from '../quality/io.js';
import type { RunStatus } from '../core/types.js';

export const SCHEMA_VERSION = '1.0.0';

export interface FileEntry {
  path: string;
  kind: 'csv' | 'md' | 'json' | 'png' | 'svg';
  rows: number | null;
  columns: string[] | null;
  sha256: string;
  bytes: number;
  description: string;
}

export function newRunId(type: string, now = new Date()): string {
  const ts = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${ts}-${type}-${crypto.randomBytes(2).toString('hex')}`;
}

/**
 * Writes all artifacts into a temporary folder; `finalize` writes manifest and atomically renames the folder.
 * A failed run never replaces an earlier report (each run has its own folder) and the LATEST pointer moves
 * only for COMPLETE/PARTIAL runs.
 */
export class ReportWriter {
  readonly files: FileEntry[] = [];
  readonly errors: string[] = [];
  readonly tmpDir: string;
  readonly finalDir: string;
  constructor(
    readonly reportsDir: string,
    readonly runId: string,
    readonly reportType: string,
  ) {
    this.finalDir = path.join(reportsDir, runId);
    this.tmpDir = path.join(reportsDir, `.tmp-${runId}`);
    if (fs.existsSync(this.finalDir)) throw new Error(`Report folder already exists: ${this.finalDir}`);
    fs.mkdirSync(this.tmpDir, { recursive: true });
  }

  private record(rel: string, data: string | Buffer, kind: FileEntry['kind'], rows: number | null, columns: string[] | null, description: string) {
    if (rel.includes('..') || path.isAbsolute(rel)) throw new Error(`bad report path ${rel}`);
    const abs = path.join(this.tmpDir, rel);
    atomicWrite(abs, data);
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    this.files.push({ path: rel.replace(/\\/g, '/'), kind, rows, columns, sha256: sha256(buf), bytes: buf.length, description });
  }

  csv(rel: string, rows: Record<string, Cell>[], description: string, header?: string[]): void {
    const h = header ?? (rows[0] ? Object.keys(rows[0]) : []);
    if (!h.length) {
      // never emit a header-less file: an explicit marker row says the set is empty
      this.record(rel, objectsToCsv([{ note: 'NO_ROWS' }], ['note']), 'csv', 0, ['note'], description);
      return;
    }
    this.record(rel, objectsToCsv(rows, h), 'csv', rows.length, h, description);
  }

  md(rel: string, text: string, description: string): void {
    this.record(rel, redact(text), 'md', null, null, description);
  }

  json(rel: string, value: unknown, description: string): void {
    this.record(rel, safeJson(redact(value)), 'json', Array.isArray(value) ? value.length : null, null, description);
  }

  binary(rel: string, data: Buffer, kind: 'png' | 'svg', description: string): void {
    this.record(rel, data, kind, null, null, description);
  }

  has(rel: string): boolean {
    return this.files.some((f) => f.path === rel);
  }

  finalize(manifest: Record<string, unknown>, status: RunStatus): string {
    const m = {
      schema_version: SCHEMA_VERSION,
      report_type: this.reportType,
      run_id: this.runId,
      status,
      ...manifest,
      errors: this.errors,
      files: this.files,
    };
    atomicWrite(path.join(this.tmpDir, 'manifest.json'), safeJson(redact(m)));
    fs.renameSync(this.tmpDir, this.finalDir);
    if (status !== 'FAILED') atomicWrite(path.join(this.reportsDir, `LATEST_${this.reportType}.txt`), this.runId + '\n');
    return this.finalDir;
  }
}

/** Rough token estimate for upload budgeting (~4 chars/token). */
export function estimateTokens(bytes: number): number {
  return Math.ceil(bytes / 4);
}

export function fmtPct(x: number | null | undefined, digits = 1): string {
  return typeof x === 'number' && Number.isFinite(x) ? `${(x * 100).toFixed(digits)}%` : 'н/д';
}

export function fmtNum(x: number | null | undefined, digits = 2): string {
  if (typeof x !== 'number' || !Number.isFinite(x)) return 'н/д';
  if (Math.abs(x) >= 1e9) return `${(x / 1e9).toFixed(digits)}B`;
  if (Math.abs(x) >= 1e6) return `${(x / 1e6).toFixed(digits)}M`;
  return x.toFixed(digits);
}

export function mdTable(header: string[], rows: (string | number | null | undefined)[][]): string {
  const esc = (v: string | number | null | undefined) => (v === null || v === undefined ? 'н/д' : String(v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' '));
  return [`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.map(esc).join(' | ')} |`)].join('\n');
}

/** Rounded number for CSV output (keeps sign, never rounds raw entry/stop levels: callers pass digits=4+). */
export function rnd(x: number | null | undefined, digits = 4): number | null {
  if (typeof x !== 'number' || !Number.isFinite(x)) return null;
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}
