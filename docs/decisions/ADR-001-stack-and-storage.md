# ADR-001: Stack, storage, ingestion

**Status:** accepted · 2026-12-02

## Decision

- Node.js ≥22, TypeScript strict (`noUncheckedIndexedAccess`), ESM, `tsx` для запуска без сборки (`npm run …`),
  `tsc` для проверки типов и сборки в `dist/`.
- DuckDB через `@duckdb/node-api` 2.x (поддерживаемый клиент; бинарники под macOS arm64/x64, Linux, Windows
  в lockfile). SQLite не понадобился.
- Вставка через NDJSON + `read_json(columns={…})` вместо Appender: явные типы, одна реализация для всех таблиц.
- Commander (CLI), Zod (валидация конфигов и импортов), decimal.js (деньги/количество в журнале),
  Vitest, ESLint (typescript-eslint), Prettier.
- Графики: собственный минимальный SVG-рендер → PNG через `@resvg/resvg-js` (headless, без браузера, без
  Playwright). Причина: детерминизм, отсутствие тяжелых зависимостей, подписи осей/единиц/источника под контролем.

## Consequences

- Один процесс, без серверов. Память ограничена объемом рядов в `buildAnalysis` (см. limitations).
- Для очень больших вселенных может понадобиться перенос расчета признаков в SQL/по чанкам.
