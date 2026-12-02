# user/

Ваши локальные файлы. Все, кроме `templates/` и этого README, исключено из git (`.gitignore`).

- `config.json` — ваши параметры риска (`account_equity`, `available_cash` и т.д.); образец в `templates/config.json`.
- `fill.json`, `stop-confirmation.json`, `close-fill.json`, `reversal.json` — записи журнала; образцы в `templates/`.
- `review.json`, `themes.json` — импорт проверенных вами AI-выводов и тем.
- `ai/<run-id>/` — рекомендуется хранить ответы AI здесь.

Значения в шаблонах вымышлены (тикер BOXR существует только в синтетическом offline-наборе).
Поле `owner_confirmed: true` означает, что вы сами подтверждаете факт сделки/стопа у брокера (или бумажную сделку).
Скрипт ничего не отправляет брокеру.
