import { describe, expect, it } from 'vitest';
import { dec, orderFee, proposeLongStop, sizePosition } from '../../src/portfolio/risk.js';
import { loadConfig } from '../../src/core/config.js';
import { parseCsv, redact, safeJson, safeResolve, toCsv, UserError } from '../../src/quality/io.js';
import { buildPrompt, KNOWN_PLACEHOLDERS, PROMPT_IDS } from '../../src/reporting/prompts.js';

const risk = { ...loadConfig({ profile: 'offline' }).risk, account_equity: 100000, available_cash: 100000 };

describe('fees and sizing', () => {
  it('per-share fee with minimum and percent cap', () => {
    const f = { per_share: 0.005, min_per_order: 1, max_pct_of_trade: 0.01 };
    expect(orderFee(dec(10), dec(50), f).toNumber()).toBe(1); // 0.05 -> min 1
    expect(orderFee(dec(1000), dec(50), f).toNumber()).toBe(5);
    expect(orderFee(dec(10), dec(5), f).toNumber()).toBe(0.5); // cap 1% of $50
    expect(orderFee(dec(0), dec(5), f).toNumber()).toBe(0);
  });
  it('quantity respects risk budget including fees and slippage', () => {
    const r = sizePosition({ entry: 50, stop: 45, equity: 100000, cash: 100000, openRiskUsd: 0, risk });
    expect(r.status).toBe('OK');
    // budget 500; rps = 5 + 2*0.05 = 5.1 -> 98 shares; fees 1+1 -> 98*5.1+2 = 501.8 > 500 -> 97
    expect(r.quantity).toBe(97);
    expect(Number(r.total_risk)).toBeLessThanOrEqual(500);
    expect(r.binding_constraint).toBe('risk_budget');
  });
  it('max notional and cash bind when appropriate', () => {
    expect(sizePosition({ entry: 100, stop: 99.5, equity: 100000, cash: 100000, openRiskUsd: 0, risk }).binding_constraint).toBe('max_position_notional');
    expect(sizePosition({ entry: 100, stop: 90, equity: 100000, cash: 500, openRiskUsd: 0, risk }).quantity).toBe(4);
  });
  it('invalid / analytic-only / cap reached', () => {
    expect(sizePosition({ entry: 50, stop: 50, equity: 1, cash: 1, openRiskUsd: 0, risk }).status).toBe('INVALID');
    expect(sizePosition({ entry: 50, stop: 45, equity: null, cash: null, openRiskUsd: 0, risk }).status).toBe('ANALYTIC_ONLY');
    expect(sizePosition({ entry: 50, stop: 45, equity: 100000, cash: 100000, openRiskUsd: 2000, risk }).reasons).toContain('PORTFOLIO_OPEN_RISK_CAP_REACHED');
    // negative risk is never treated as credit
    expect(sizePosition({ entry: 50, stop: 45, equity: 100000, cash: 100000, openRiskUsd: -5000, risk }).quantity).toBe(97);
  });
  it('long stop proposals are monotonic and never marketable', () => {
    expect(proposeLongStop(40, 45, 50)).toMatchObject({ proposed: 45, action: 'RAISE_STOP' });
    expect(proposeLongStop(40, 35, 50)).toMatchObject({ proposed: 40, action: 'HOLD' });
    expect(proposeLongStop(40, 51, 50)).toMatchObject({ proposed: 40, action: 'CHECK_BROKER' });
    expect(proposeLongStop(40, 45, 39)).toMatchObject({ action: 'EXIT_REVIEW' });
    expect(proposeLongStop(null, 45, 50).action).toBe('CHECK_BROKER');
    expect(proposeLongStop(40, 45, null).action).toBe('CHECK_BROKER');
    for (let i = 0; i < 200; i++) {
      const c = Math.random() * 100;
      const cand = Math.random() * 120;
      const m = c + Math.random() * 50;
      const p = proposeLongStop(c, cand, m);
      expect(p.proposed!).toBeGreaterThanOrEqual(c);
      expect(p.proposed!).toBeLessThan(m);
    }
  });
});

describe('io safety', () => {
  it('CSV escapes formula injection in text but keeps negative numbers', () => {
    const csv = toCsv(['a', 'b', 'c'], [['=HYPERLINK("x")', -5, 'a,b'], ['@cmd', null, '+1']]);
    expect(csv).toBe(`a,b,c\r\n"'=HYPERLINK(""x"")",-5,"a,b"\r\n'@cmd,,'+1\r\n`);
    expect(parseCsv(csv)[1]).toEqual([`'=HYPERLINK("x")`, '-5', 'a,b']);
  });
  it('JSON never contains NaN/Infinity', () => {
    expect(safeJson({ a: Number.NaN, b: Infinity, c: 1 }, 0)).toBe('{"a":null,"b":null,"c":1}');
  });
  it('redacts secrets by key, by URL param and by value', () => {
    process.env.FRED_API_KEY = 'abcdef1234567890';
    const r = redact({ api_key: 'xyz', url: 'https://api.stlouisfed.org/x?series_id=A&api_key=abcdef1234567890', note: 'key abcdef1234567890', n: 3 });
    expect(r).toEqual({ api_key: '[REDACTED]', url: 'https://api.stlouisfed.org/x?series_id=A&api_key=[REDACTED]', note: 'key [REDACTED]', n: 3 });
    delete process.env.FRED_API_KEY;
  });
  it('path traversal is rejected', () => {
    expect(() => safeResolve('../../etc/passwd', [process.cwd()])).toThrow(UserError);
    expect(safeResolve('user/x.json', [process.cwd()])).toContain('user');
  });
});

describe('prompts', () => {
  it('every template renders with no unreplaced placeholders and includes the common block', () => {
    for (const id of PROMPT_IDS) {
      const p = buildPrompt(id, { runId: 'R1', asOf: '2026-11-30', files: ['a.csv'], tickers: ['AAA', 'BBB'], batchId: 'batch_001', ticker: 'AAA' });
      for (const ph of KNOWN_PLACEHOLDERS) expect(p.text, `${id} ${ph}`).not.toContain(ph);
      expect(p.text).toContain('R1');
      expect(p.text).toContain('Ты независимый аналитик');
    }
  });
});
