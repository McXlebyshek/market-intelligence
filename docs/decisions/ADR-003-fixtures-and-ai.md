# ADR-003: Synthetic fixtures, manual AI, prompts

**Status:** accepted · 2026-12-02

## Decision

- Offline-режим использует детерминированный генератор синтетического рынка (`src/fixtures/generator.ts`,
  PRNG mulberry32) вместо закоммиченных реальных данных: нет лицензионных рисков, а нужные краевые случаи
  (сплит, смена тикера, делистинг, IPO, классы акций, preferred/warrant/unit, ADR, REIT, банк, биотех без
  выручки, нет CIK, устаревшие бары, YTD-only cash flow, 10-K/A restatement, ревизия CPI) создаются явно.
  Тикеры вымышлены (бенчмарки `XMKT`…), каждый отчет помечен *SYNTHETIC*.
- AI не вызывается программно. Шаблоны промптов извлечены дословно из `market-intelligence-workflow.md`
  (`prompts/00_common.md` … `09_emergency.md`); генератор подставляет run_id, as_of, фактические имена файлов,
  тикеры и batch id и встраивает общий блок в каждый запрос. Тест проверяет отсутствие неподставленных плейсхолдеров.
- Импорт AI-ответов (`thesis:import`) требует `reviewed_by_owner: true`, хранится как мнение и не меняет журнал
  или подтвержденные стопы.
