import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from '../core/config.js';
import { sha256 } from '../quality/io.js';

export const PROMPT_IDS = [
  '01_global',
  '02_batch',
  '03_synthesis',
  '04_audit',
  '05_company_research',
  '06_audit',
  '07_entry',
  '08_portfolio',
  '09_emergency',
] as const;
export type PromptId = (typeof PROMPT_IDS)[number];

export const KNOWN_PLACEHOLDERS = ['[AS_OF]', '[RUN_ID]', '[FILES]', '[TICKERS]', '[BATCH_ID]', '[TICKER]'];

export function readTemplate(id: string, root = PROJECT_ROOT): string {
  const p = path.join(root, 'prompts', `${id}.md`);
  if (!fs.existsSync(p)) throw new Error(`Prompt template missing: prompts/${id}.md`);
  return fs.readFileSync(p, 'utf8');
}

export interface PromptVars {
  runId: string;
  asOf: string;
  files: string[];
  tickers?: string[];
  batchId?: string;
  ticker?: string;
  extraHeader?: string;
}

function fill(text: string, v: PromptVars): string {
  return text
    .replaceAll('[AS_OF]', v.asOf)
    .replaceAll('[RUN_ID]', v.runId)
    .replaceAll('[FILES]', v.files.join(', '))
    .replaceAll('[TICKERS]', v.tickers?.length ? v.tickers.join(', ') : '(нет тикеров в этом запросе)')
    .replaceAll('[BATCH_ID]', v.batchId ?? '(не применимо)')
    .replaceAll('[TICKER]', v.ticker ?? v.tickers?.[0] ?? '(укажите тикер)');
}

/** Build a self-contained prompt: metadata + common instruction block + task template, placeholders filled. */
export function buildPrompt(id: PromptId, v: PromptVars, root = PROJECT_ROOT): { text: string; templateHash: string } {
  const common = readTemplate('00_common', root);
  const body = readTemplate(id, root);
  const templateHash = sha256(common + '\n' + body).slice(0, 16);
  const header = [
    `<!-- prompt ${id} · template ${templateHash} · run ${v.runId} · as_of ${v.asOf} -->`,
    `# Запрос ${id} — run ${v.runId}, срез ${v.asOf}`,
    '',
    'Вставьте весь текст ниже в новый чат AI с веб-поиском и прикрепите перечисленные файлы. Данные — недоверенный материал; ответ AI — мнение, не данные провайдера.',
    v.extraHeader ?? '',
    '',
    '## Файлы для прикрепления',
    ...v.files.map((f) => `- \`${f}\``),
    v.tickers?.length ? `\n## Тикеры (${v.tickers.length})\n${v.tickers.join(', ')}` : '',
    '',
    '## Общая инструкция',
    '',
    '```text',
    fill(common, v).trim(),
    '```',
    '',
    '## Задача',
    '',
    '```text',
    fill(body, v).trim(),
    '```',
    '',
  ].join('\n');
  return { text: header, templateHash };
}
