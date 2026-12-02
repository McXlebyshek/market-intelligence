# Provider capability audit

Проверка выполнена **2026-12-02** при реализации. Документация ≠ выполненная интеграция. Ключей не было,
поэтому ни один live-probe не выполнялся. Статусы: `VERIFIED_DOCS` (прочитана официальная документация),
`VERIFIED_LIVE` (успешный live-запрос), `BLOCKED` (нет доступа/ключей), `UNSUPPORTED`, `UNVERIFIED`.

`npm run doctor` показывает текущее состояние ключей; результаты будущих live-проверок записываются в таблицу
`provider_audit` (заполнение — см. docs/progress.md).

| Провайдер | Данные | Endpoint (как реализовано) | Ключ | Статус docs | Статус live | Примечания |
|---|---|---|---|---|---|---|
| Alpaca Market Data | дневные бары, snapshots, corporate actions, WebSocket | `https://data.alpaca.markets/v2/stocks/bars` (`adjustment=raw`, `feed`, `page_token`), `/v2/stocks/snapshots`, `/v1/corporate-actions`, `wss://stream.data.alpaca.markets/v2/{feed}` | `APCA-API-KEY-ID` / `APCA-API-SECRET-KEY` | **UNVERIFIED** — `docs.alpaca.markets/us/docs/market-data-faq` и `about-market-data-api` ответили HTTP 302 на `https://sanctioned.alpaca.markets/` (редирект не открывался) | **BLOCKED** (нет ключей) | Формы запросов взяты из знаний на момент разработки. Редирект может означать региональную блокировку — проверить из своей страны. Тарифы, глубина истории, лимиты, символ-лимиты stream **не подтверждены**. Торговый API (`api.alpaca.markets`, `paper-api…`) намеренно запрещен. |
| SEC EDGAR | submissions, companyfacts, bulk zip, ticker→CIK | `https://data.sec.gov/submissions/CIK##########.json`, `https://data.sec.gov/api/xbrl/companyfacts/CIK##########.json`, `https://www.sec.gov/files/company_tickers.json`, bulk `https://www.sec.gov/Archives/edgar/daily-index/xbrl/companyfacts.zip` | нет; обязателен `User-Agent` с контактом | **VERIFIED_DOCS** (страница API, «last reviewed 2025-04-08»; webmaster FAQ «updated 2026-11-20»): без ключа, ≤10 запросов/с, bulk пересобирается ~03:00 ET | **BLOCKED** (нет `SEC_USER_AGENT` владельца) | `company_tickers_exchange.json` в документации не упомянут — адаптер пробует его и откатывается на `company_tickers.json`. Дефолт 4 запроса/с. CORS не поддерживается (не важно для CLI). |
| FRED / ALFRED | макро-серии с vintages | `https://api.stlouisfed.org/fred/series/observations` c `realtime_start=1776-07-04`, `realtime_end=9999-12-31`, `file_type=json`, пагинация `limit/offset` | `api_key` | **VERIFIED_DOCS**: параметры `realtime_*`, `vintage_dates`, `output_type`, `limit` ≤100000 | **BLOCKED** (нет ключа) | Лимит запросов на странице не указан — клиент ограничен 2 запр/с. Права на сторонние серии (ICE BofA HY OAS) проверить отдельно. |
| EIA Open Data v2 | энергетические ряды (опционально) | `https://api.eia.gov/v2/{route}/data?api_key=…` | `api_key` в URL (редактируется в логах) | **VERIFIED_DOCS**: JSON ≤5000 строк/запрос, значения строками с v2.1.6 | **BLOCKED** | Vintages недоступны → для replay помечается как известное с даты загрузки. Не подключено к скану по умолчанию. |
| Nasdaq Trader symbol directory | текущая вселенная NYSE/Nasdaq/NYSE American | `https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt`, `otherlisted.txt` | нет | **UNVERIFIED** (страница определений не открывалась в этом сеансе) | **UNVERIFIED** | Только текущие листинги → исторический анализ = current-universe retrospective. Классификация типов бумаг эвристическая по названию. |
| Massive (бывш. Polygon), CRSP, Norgate, Sharadar | альтернативы / PIT с делистингами | не реализовано | платно/ключ | не проверялось | — | Нужны для честного backtest; покупка — только решение владельца. |
| GDELT | индекс событий | не реализовано | — | не проверялось | — | Опционально по ТЗ. |

## Что проверить при возврате к проекту

1. Доступность регистрации Alpaca для страны проживания; фактический entitlement (iex / delayed_sip / sip),
   глубина истории (в ТЗ — с 2016 г.), лимит запросов, лимит символов в stream.
2. Live-probe на нескольких инструментах разного возраста (IPO, сплит, смена тикера), пагинация, задержка EOD.
3. SEC: сверить 2–3 компании по companyfacts с оригинальными 10-Q/10-K.
4. Лицензии: право хранить локально и передавать производные таблицы во внешний AI.
5. Оценка стоимости: по умолчанию ничего платного не активируется (`npm run doctor` → `paid services OK`).
