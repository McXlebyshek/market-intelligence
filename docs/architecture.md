# Architecture

```mermaid
flowchart LR
  P[providers: alpaca / sec / fred / eia / nasdaqtrader / fixture] -->|HttpClient allowlist, retry, rate| S[sync: universe, raw bars, CA, XBRL facts, macro vintages]
  S --> DB[(DuckDB: append-only revisions, available_at)]
  DB --> A[buildAnalysis(as_of): PIT bars/actions/periods, split adjust, features, eligibility]
  A --> M[market: regime, breadth, sectors, macro, history]
  A --> SC[screens: independent slices, composite, dedupe, batches]
  A --> ST[strategies: 9 independent modules]
  M & SC & ST --> R[reports: CSV/MD/JSON/PNG + manifest + prompts]
  L[ledger: manual fills/stops/closes] --> PR[portfolio review]
  A --> PR --> R
  A --> BT[backtest replay] --> R
```

## Принципы

- **Код считает, AI интерпретирует, владелец решает.** LLM не вызывается программно; ордера не отправляются.
- **Point-in-time.** Каждая запись имеет `available_at`. `buildAnalysis(as_of)` читает только
  `available_at <= cutoff(as_of)`: бары — закрытие сессии + задержка; исправления — время загрузки;
  отчетность — следующая сессия после подачи; макро — vintage `realtime_start <= as_of`; сплиты — только
  вступившие в силу и известные. Тесты: `tests/integration/pipeline.test.ts` (PIT, ревизии, restatement),
  `tests/unit/strategies.test.ts` (Darvas без look-ahead).
- **Raw vs adjusted.** В БД только raw. Корректировки считаются на лету для `as_of`. Ledger и стопы — raw.
- **Идентичность.** `instrument_id` ≠ тикер ≠ CIK; `symbol_history` хранит смены тикеров; классы акций
  дедуплицируются по эмитенту.
- **Ничего не теряется молча.** Каждый инструмент получает ветку (`MAIN/EMERGING/YOUNG/MISSING_DATA/
  BENCHMARK/EXCLUDED`) и причины; все кандидаты попадают ровно в один batch; ошибки провайдеров → `PARTIAL`.
- **Отчеты неизменяемы.** Каждый прогон — новая папка `reports/<UTC-run-id>`; запись во временную папку и
  атомарное переименование; `LATEST_<type>.txt` двигается только для не-FAILED прогонов.

## Хранилище

DuckDB (`@duckdb/node-api`) — один файл `data/<profile>/market.duckdb`. Массовая вставка через временный NDJSON
и `read_json` с явными типами (быстро и без зависимости от Appender API). Миграции версионированы
(`schema_migrations`); перед миграцией и записью в журнал делается копия файла в `data/backups/`.
`export:parquet` выгружает бары в Parquet с партиционированием по interval/year.

## Производительность

Измерено только на синтетике (50 инструментов, ~68 тыс. баров, Windows 11, Node 24, `MI_STATS=1`):
`scan:market` с первичной загрузкой 16.3 с / пик RSS 459 МБ; повторный `scan:market` 2.6 с / 374 МБ;
`research` (3 тикера) 2.2 с; `backtest` 1.1 с; размер БД 17 МБ. Полный рынок (~5–6 тыс. бумаг × 10 лет ≈ 15 млн баров) **не измерялся**;
`buildAnalysis` держит все ряды в памяти — ожидаемо несколько ГБ, целевой лимит 8 ГБ требует проверки
(см. docs/known-limitations.md).
