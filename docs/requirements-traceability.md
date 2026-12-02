# Requirements → components → tests → acceptance

| Требование (ТЗ §) | Компонент | Тесты | Статус |
|---|---|---|---|
| §1 offline demo без ключей | `src/fixtures`, `providers/fixture.ts`, `scripts/demo.ts` | e2e `cli.test.ts` | PASS |
| §1 никаких ордеров / платных API | `providers/http.ts` allowlist, нет торговых модулей | `providers.test.ts` (forbidden hosts), doctor | PASS |
| §3 провайдеры + аудит | `providers/*`, `docs/provider-audit.md` | contract tests | адаптеры PASS (фикстуры); live BLOCKED |
| §3 надежность (retry, backoff, Retry-After, timeout, breaker, size cap) | `HttpClient` | `providers.test.ts` | PASS |
| §3 инкремент по watermark + overlap, idempotent upsert | `cli/sync.ts`, `ingestBars` | integration (re-sync, revisions) | PASS |
| §4 модель данных, PIT, ревизии | `storage/db.ts`, `repository.ts` | integration PIT | PASS |
| §4 raw vs adjusted, сплиты, TR | `normalization/prices.ts` | `prices-eligibility.test.ts` | PASS |
| §4 instrument_id ≠ тикер, классы, смена тикера | `symbol_history`, `pipeline.ts` | integration + e2e (OLDT) | PASS |
| §4 decimal в журнале, null с reason codes | `portfolio/ledger.ts`, `fundamentals.ts` | ledger + fundamentals tests | PASS |
| §5 вселенная, ветки, причины, без тихих отказов | `universe/eligibility.ts` | eligibility tests, integration | PASS |
| §5 исторический контекст, breadth, макро, секторы, сезонность | `analytics/market.ts` | integration (report), e2e | PASS (current-universe retrospective) |
| §5 темы | `themes:import`, `13_themes.csv` | — (ручной ввод) | PARTIAL |
| §6 feature dictionary | `analytics/*`, `docs/data-dictionary.md` | indicators/fundamentals goldens | PASS (ROIC не реализован) |
| §6 XBRL нормализация (YTD, Q4, restatement, 53 нед., единицы) | `normalization/financials.ts` | fundamentals tests | PASS (FX нет) |
| §7 режим рынка, независимые срезы, composite с coverage | `market.ts`, `screen.ts` | integration | PASS |
| §7 funnel: все компании в CSV, batches, без усечения | `market-report.ts` | integration + e2e | PASS |
| §8 Darvas state machine без look-ahead | `strategies/darvas.ts` | `strategies.test.ts` | PASS |
| §8 momentum, 52w, RS, VCP, CAN SLIM, Stage, earnings proxy, pullback | `strategies/others.ts` | strategies + integration | PASS (proxy-ограничения помечены) |
| §9 snapshot / bounded stream, freshness, IEX≠SIP | `alpaca.ts`, `research/shared.ts` | contract (snapshot), e2e (fixture) | stream UNVERIFIED live |
| §10 риск, размер позиции, комиссии, open risk, стресс, корреляции | `portfolio/risk.ts`, `review.ts` | risk + review tests | PASS |
| §10 паспорт, стоп-предложения ≠ подтверждение, действия | `ledger.ts`, `review.ts` | integration + e2e | PASS |
| §11 CLI-контракт, флаги, коды выхода, шаблоны | `cli/main.ts`, `templates.ts` | e2e | PASS |
| §11 формат отчетов, manifest, sources, CSV-безопасность | `reporting/*` | integration (hashes), risk-io | PASS (PDF нет) |
| §12 промпты с реальными файлами, импорт AI с валидацией | `reporting/prompts.ts`, `thesis:import` | risk-io (placeholders), e2e | PASS |
| §13 backtest: next-open, gap, fees, baselines, сегменты, стресс | `backtest/*` | backtest-exact, integration | PARTIAL (нет B/C/D, bootstrap, PIT) |
| §15 тесты и CI | `tests/*`, `.github/workflows/ci.yml` | — | PASS |
| §15 документация | `README.md`, `docs/*` | — | PASS |
