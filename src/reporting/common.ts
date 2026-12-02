import type { Config } from '../core/config.js';
import { redact, sha256, safeJson } from '../quality/io.js';
import type { Db } from '../storage/db.js';
import { buildPrompt, type PromptId } from './prompts.js';
import { estimateTokens, mdTable, type ReportWriter } from './writer.js';

export const DISCLAIMER =
  '> Аналитический материал. Не инвестиционная рекомендация и не торговый сигнал. Система не отправляет ордера и не гарантирует доходность. Перед любой сделкой проверьте исполнимую котировку и ордера у брокера.';

export function syntheticBanner(cfg: Config): string {
  return cfg.mode === 'offline' ? '\n> **ВНИМАНИЕ: SYNTHETIC DEMO DATA.** Все тикеры, компании и числа вымышлены (offline fixtures). Не использовать для реальных решений.\n' : '';
}

export interface CommonCtx {
  cfg: Config;
  db: Db;
  runId: string;
  asOf: string;
  reportType: string;
  feeds: string[];
  priceAdjustment: string;
  coverage: Record<string, unknown>;
  qualityLines: string[];
  readmeLines: string[];
  status: 'COMPLETE' | 'PARTIAL' | 'FAILED';
}

export async function sourcesRows(db: Db, cfg: Config): Promise<Record<string, string | null>[]> {
  const lastSync = await db.getState('last_sync');
  const rng = await db.one(`SELECT min(session_date)::VARCHAR AS a, max(session_date)::VARCHAR AS b, string_agg(DISTINCT provider, '+') AS p, string_agg(DISTINCT feed, '+') AS f FROM bars`);
  const facts = await db.one(`SELECT min(filed)::VARCHAR AS a, max(filed)::VARCHAR AS b, count(DISTINCT cik)::INTEGER AS n FROM facts`);
  const macro = await db.one(`SELECT min(observation_date)::VARCHAR AS a, max(observation_date)::VARCHAR AS b, string_agg(DISTINCT source, '+') AS s FROM macro_observations`);
  const offline = cfg.mode === 'offline';
  return [
    {
      source_id: 'PRICES_D1',
      provider: (rng?.p as string) ?? null,
      endpoint_or_url: offline ? 'synthetic generator src/fixtures/generator.ts' : 'https://data.alpaca.markets/v2/stocks/bars (adjustment=raw)',
      accession_or_release: null,
      observation_range: `${rng?.a ?? '?'}..${rng?.b ?? '?'}`,
      available_rule: `session close + ${cfg.availability.eod_delay_minutes} min; corrections available from fetch time`,
      fetched_at: lastSync,
      entitlement: (rng?.f as string) ?? null,
      caveats: offline ? 'SYNTHETIC' : 'IEX feed = single venue, not consolidated volume; verify entitlement',
    },
    {
      source_id: 'CORP_ACTIONS',
      provider: offline ? 'fixture' : 'alpaca',
      endpoint_or_url: offline ? 'fixture' : 'https://data.alpaca.markets/v1/corporate-actions',
      accession_or_release: null,
      observation_range: null,
      available_rule: 'effective_date <= as_of and available_at <= cutoff',
      fetched_at: lastSync,
      entitlement: null,
      caveats: 'announcement times often unknown; splits applied from ex-date',
    },
    {
      source_id: 'FUNDAMENTALS_XBRL',
      provider: offline ? 'fixture' : 'SEC EDGAR',
      endpoint_or_url: offline ? 'fixture companyfacts-like JSON' : 'https://data.sec.gov/api/xbrl/companyfacts/CIK##########.json',
      accession_or_release: 'per fact (see company files)',
      observation_range: `filed ${facts?.a ?? '?'}..${facts?.b ?? '?'}; issuers=${facts?.n ?? 0}`,
      available_rule: 'next session after filed date (conservative)',
      fetched_at: lastSync,
      entitlement: offline ? 'n/a' : 'public, no key; User-Agent required',
      caveats: 'tag mapping heuristics; YTD-derived quarters; finance/REIT metrics differ',
    },
    {
      source_id: 'MACRO',
      provider: (macro?.s as string) ?? null,
      endpoint_or_url: offline ? 'fixture' : 'https://api.stlouisfed.org/fred/series/observations (realtime vintages)',
      accession_or_release: 'vintage = realtime_start',
      observation_range: `${macro?.a ?? '?'}..${macro?.b ?? '?'}`,
      available_rule: 'latest vintage with realtime_start <= as_of',
      fetched_at: lastSync,
      entitlement: offline ? 'n/a' : 'FRED API key',
      caveats: 'check redistribution terms of third-party series (e.g. ICE BofA)',
    },
    {
      source_id: 'UNIVERSE',
      provider: offline ? 'fixture' : 'Nasdaq Trader symbol directory + SEC ticker map',
      endpoint_or_url: offline ? 'fixture' : 'https://www.nasdaqtrader.com/dynamic/SymDir/{nasdaqlisted,otherlisted}.txt',
      accession_or_release: null,
      observation_range: 'current listings',
      available_rule: 'current snapshot; NOT a point-in-time historical universe',
      fetched_at: lastSync,
      entitlement: 'public',
      caveats: 'survivorship bias in retrospective analysis; type classification is heuristic',
    },
  ];
}

export async function writeCommon(w: ReportWriter, c: CommonCtx, uploadGroups: { title: string; files: string[]; note?: string }[]): Promise<void> {
  w.csv('sources.csv', await sourcesRows(c.db, c.cfg), 'Data sources, endpoints (no keys), availability rules');
  const cfgSnap = redact(c.cfg);
  w.json('config_snapshot.json', { config_hash: sha256(safeJson(cfgSnap)).slice(0, 16), config: cfgSnap }, 'Config used (no secrets)');
  w.md(
    'data_quality.md',
    [`# Качество данных — ${c.reportType} ${c.runId}`, syntheticBanner(c.cfg), `- as_of: **${c.asOf}** (последняя завершенная сессия США)`, `- feeds: ${c.feeds.join(', ') || 'н/д'}`, `- price adjustment: ${c.priceAdjustment}`, `- статус: **${c.status}**`, '', ...c.qualityLines].join('\n'),
    'Coverage, missing data, PIT caveats',
  );
  const sizes = new Map(w.files.map((f) => [f.path, f.bytes]));
  const lines: string[] = [`# Индекс загрузки в AI — ${c.runId}`, syntheticBanner(c.cfg), 'Загружайте группами. Оценка токенов приблизительная (~4 символа/токен). Не смешивайте разные run_id без явного сравнения.', ''];
  for (const g of uploadGroups) {
    const present = g.files.filter((f) => sizes.has(f) || f.endsWith('/'));
    const bytes = present.reduce((t, f) => t + (sizes.get(f) ?? [...sizes.entries()].filter(([p]) => p.startsWith(f)).reduce((a, [, b]) => a + b, 0)), 0);
    lines.push(`## ${g.title}`, g.note ?? '', mdTable(['file', 'KB'], present.map((f) => [f, ((sizes.get(f) ?? 0) / 1024).toFixed(1)])), `Итого ≈ ${estimateTokens(bytes).toLocaleString('en-US')} токенов${estimateTokens(bytes) > c.cfg.report.token_budget_per_upload ? ' — **больше бюджета, загружайте частями**' : ''}`, '');
  }
  w.md('ai_upload_index.md', lines.join('\n'), 'What to upload to AI, in which order, with token estimates');
  w.md(
    '00_README.md',
    [
      `# ${c.reportType} report — ${c.runId}`,
      syntheticBanner(c.cfg),
      DISCLAIMER,
      '',
      `- as_of: **${c.asOf}**, run_id: \`${c.runId}\`, статус: **${c.status}**`,
      `- Сначала прочитайте \`manifest.json\`, \`data_quality.md\`, \`ai_upload_index.md\`.`,
      `- Готовые запросы для AI — в папке \`prompts/\` (имена файлов и даты уже подставлены).`,
      '',
      ...c.readmeLines,
    ].join('\n'),
    'Start here',
  );
}

export function writePrompts(w: ReportWriter, items: { id: PromptId; file: string; files: string[]; tickers?: string[]; batchId?: string; ticker?: string }[], c: { runId: string; asOf: string }): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const it of items) {
    const p = buildPrompt(it.id, { runId: c.runId, asOf: c.asOf, files: it.files, tickers: it.tickers, batchId: it.batchId, ticker: it.ticker });
    hashes[it.file] = p.templateHash;
    w.md(`prompts/${it.file}`, p.text, `AI prompt ${it.id}`);
  }
  return hashes;
}
