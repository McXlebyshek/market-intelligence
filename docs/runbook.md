# Runbook

## Еженедельный цикл
```
npm run scan:market -- --profile live           → AI 01 → 02 (каждый batch) → 03 → 04 (другая модель)
npm run watchlist:add -- TICKERS                → npm run research -- TICKERS → AI 05/06
npm run review:portfolio -- --profile live      → AI 08 → ручные решения у брокера
```
Перед сделкой: `scan:entries --watchlist --stream-seconds 30` → AI 07 → проверка котировки у брокера.

## Данные и бэкапы
- БД: `data/<profile>/market.duckdb`. Бэкапы создаются автоматически перед миграциями и записями в журнал:
  `data/backups/*.bak`. Восстановление: остановить команды, скопировать `.bak` поверх `market.duckdb`.
- Ваши файлы: `user/` (в git не попадает). Сохраняйте ответы AI в `user/ai/<run-id>/`.
- `npm run export:parquet` — копия баров в Parquet.

## Сбои
- `PARTIAL` в manifest: читайте `data_quality.md` и раздел errors; при критическом пропуске не принимать сделку.
- Сеть/лимиты: клиент повторяет только безопасные GET с backoff и Retry-After; после 5 подряд сбоев хоста —
  circuit breaker (перезапустите позже).
- `MI_DEBUG=1` печатает стек ошибок. `MI_FORBID_NETWORK=1` гарантирует отсутствие сетевых запросов.

## Возврат к проекту через год-два
1. `npm ci && npm run test:all` на текущей версии Node LTS.
2. Перепроверить тарифы, лицензии и доступность провайдеров (docs/provider-audit.md), календарь бирж
   (`src/core/calendar.ts` — правила и список спецзакрытий).
3. Обновить `config/default.json` (пороги — гипотезы, не оптимальные значения).
