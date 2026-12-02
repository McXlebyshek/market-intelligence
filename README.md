# Market Intelligence & Investment Research System

Локальная исследовательская система для американского рынка акций, реализованная по
[`market-intelligence-spec.md`](market-intelligence-spec.md) и
[`market-intelligence-workflow.md`](market-intelligence-workflow.md).

Путь работы: весь доступный рынок → исторические и текущие данные → количественные срезы → **ручной** AI-анализ
с веб-поиском → независимый аудит → решение владельца → **ручная** сделка у брокера → сопровождение гипотезы.

> **Это не торговый робот.** Система не отправляет ордера (даже в demo), не хранит брокерские пароли,
> не вызывает платные LLM API и не обещает доходность. Результат — воспроизводимые исследовательские пакеты
> (Markdown/CSV/JSON/PNG) и готовые промпты, которые вы сами вставляете в AI.

## Статус (честно)

| Что | Статус |
|---|---|
| Offline-демо на синтетических данных (все 4 режима + backtest) | **работает**, покрыто e2e-тестом |
| Unit / contract / integration / e2e тесты | 94 теста, все проходят (см. [docs/test-report.md](docs/test-report.md)) |
| Адаптеры Alpaca / SEC EDGAR / FRED / EIA / Nasdaq Trader | реализованы и проверены на **фикстурах ответов**; **живые запросы не проверялись** (нет ключей) — см. [docs/provider-audit.md](docs/provider-audit.md) |
| Честный backtest без survivorship bias | **нет**: нужен платный PIT-набор с делистингами; сейчас — ограниченный retrospective с предупреждением |

Все ограничения перечислены в [docs/known-limitations.md](docs/known-limitations.md), остаток работ — в
[docs/progress.md](docs/progress.md).

## Быстрый старт (без ключей, синтетические данные)

Требуется Node.js 22+ (LTS). Проверено на Windows 11 / Node 24; CI настроен на macOS и Ubuntu с Node 22.

```bash
git clone https://github.com/McXlebyshek/market-intelligence.git
cd market-intelligence
npm ci
npm run demo        # весь сценарий офлайн: отчеты появятся в ./demo-output/reports
```

Или по шагам (данные пишутся в `data/offline`, отчеты в `reports/offline`):

```bash
npm run doctor
npm run setup                       # миграции БД + шаблоны JSON в user/templates
npm run scan:market                 # глобальный скан рынка + промпты 01–04
npm run research -- BOXR VCPX NOVA  # досье компаний + промпты 05–06
npm run watchlist:add -- BOXR VCPX
npm run scan:entries -- --watchlist # сценарии входа, котировки, риск + промпт 07
npm run position:add -- --file user/templates/fill.json             # бумажная сделка (вымышленная)
npm run position:stop -- --file user/templates/stop-confirmation.json
npm run review:portfolio            # сопровождение + промпты 08–09
npm run backtest -- --strategy darvas --from 2022-01-03 --to 2026-11-30
```

**Внимание:** в offline-профиле все тикеры (`BOXR`, `NOVA`, `XMKT`…) и числа **вымышлены** и сгенерированы
детерминированно (`src/fixtures/generator.ts`). Каждый отчет помечен баннером *SYNTHETIC DEMO DATA*.

## Реальные данные (профиль `live`)

1. Скопируйте `.env.example` в `.env` и заполните (файл не попадает в git):
   - `ALPACA_API_KEY_ID`, `ALPACA_API_SECRET_KEY` — бесплатный Basic-план Alpaca Market Data (проверьте
     доступность для своей страны: при проверке документация Alpaca перенаправляла на `sanctioned.alpaca.markets`);
   - `SEC_USER_AGENT` — *ваше* имя и e-mail, например `Ivan Petrov research ivan@example.com` (правило SEC fair access);
   - `FRED_API_KEY` — бесплатный ключ FRED; `EIA_API_KEY` — опционально.
2. Создайте `user/config.json` по образцу `user/templates/config.json` и задайте `account_equity` и
   `available_cash`, иначе система выдает только аналитические уровни без количества акций.
3. Запуск с `--profile live` (или `MI_PROFILE=live`):

```bash
npm run doctor -- --profile live
npm run data:sync -- --profile live --scope market --history-years 10   # первая загрузка долгая (SEC ~4 запроса/с)
npm run scan:market -- --profile live --as-of latest
npm run scan:entries -- --profile live --watchlist --stream-seconds 30
```

Бесплатный фид Alpaca — `iex` (одна площадка, не весь рынок). Это явно помечается в отчетах; объемы IEX не
сравниваются с SIP. Без ключей live-режим **падает с понятной ошибкой**, а не подменяет данные фикстурами.

## Команды

| Команда | Что делает |
|---|---|
| `doctor` | окружение, ключи (значения скрыты), БД, отсутствие торговых хостов |
| `setup` | миграции DuckDB (с бэкапом), JSON-шаблоны в `user/templates` |
| `data:sync` | инкрементальная загрузка: вселенная, дневные бары (raw), корп. действия, SEC XBRL, FRED |
| `scan:market` | режим рынка, ширина, секторы, макро, исторический контекст, независимые срезы, batches, промпты 01–04 |
| `research TICKERS…` | досье: отчетность (PIT), оценка, цены D/W/M, события, пиры, сетапы, снимок котировки, промпты 05–06 |
| `watchlist:add / watchlist:remove` | ваш утвержденный список наблюдения |
| `scan:entries [--watchlist] [--ticker] [--stream-seconds N]` | сетапы по 9 модулям, котировки, сценарии риска, промпт 07 |
| `position:plan --file` | расчет размера позиции (не ордер) |
| `position:add / position:stop / position:close / position:reverse --file` | ручной неизменяемый журнал (paper/real) |
| `review:portfolio [--paper/--real] [--ticker]` | сравнение с исходным тезисом, предложения стопа, стресс, промпты 08–09 |
| `thesis:import --file` / `themes:import --file` | импорт проверенного вами AI-мнения / тем |
| `backtest --strategy darvas --from --to` | replay с исполнением на следующей сессии, базовые стратегии, стресс |
| `export:parquet` | выгрузка баров в Parquet |

Общие флаги: `--profile offline|live`, `--as-of YYYY-MM-DD|latest`, `--json`, `--offline` (только кэш),
`--out DIR`, `--run-id ID`, `--dry-run`, `--quiet`. Коды выхода: 0 — успех (COMPLETE/PARTIAL),
1 — сбой, 2 — ошибка ввода/конфигурации.

## Как пользоваться с AI

Каждый отчет лежит в `reports/<UTC-run-id>/`. Начинайте с `00_README.md`, `manifest.json`, `data_quality.md`,
`ai_upload_index.md`. В папке `prompts/` — готовые запросы с уже подставленными датой, run_id, именами файлов и
тикерами. Вставьте текст в чат AI с веб-поиском и прикрепите перечисленные файлы. Порядок работы и все шаблоны —
в [`market-intelligence-workflow.md`](market-intelligence-workflow.md).

## Структура

```
src/cli          команды, синхронизация, провайдеры по конфигу
src/providers    alpaca, sec (+ zip-ридер bulk), fred, eia, nasdaqtrader, fixture, http (allowlist/retry)
src/storage      DuckDB, миграции, репозиторий с PIT-выборками
src/normalization корпоративные действия, XBRL → дискретные кварталы
src/analytics    индикаторы, фундаментал, рынок/секторы/макро, история оценки
src/screening    вселенная → признаки → независимые срезы → batches
src/strategies   Darvas, momentum, 52w high, RS, VCP, CAN SLIM, Stage, earnings reaction, pullback
src/research     досье, сценарии входа
src/portfolio    журнал, риск, сопровождение
src/backtest     replay и метрики
src/reporting    CSV/MD/JSON/PNG, manifest, промпты
config/          default / offline / live
prompts/         шаблоны промптов из workflow-документа
docs/            архитектура, аудит провайдеров, словарь данных, ADR, тест-репорт, ограничения
```

## Безопасность

- HTTP-клиент разрешает только хосты данных (allowlist), торговые хосты Alpaca запрещены и проверяются тестом.
- Секреты только в `.env`; логи, отчеты и `config_snapshot.json` проходят редактирование.
- Импорт JSON валидируется схемой; пути вне проекта/`user/` отклоняются; содержимое никогда не исполняется.
- CSV защищены от formula injection; NaN/Infinity не попадают в выгрузки.

## Лицензия

MIT. Данные провайдеров подчиняются их собственным условиям — проверьте права на хранение и передачу во внешний AI.
