# notifications

SMS сотруднику и безопасные Telegram-сигналы по R-02/R-06.
`domain` задаёт разрешённые поля и порт доставки, `application` управляет отправкой.
Отправка SMS — `relay` `DispatchRelay` + `SmsPort` (`HttpSmsPort`, conservative), отделяет
ACCEPTED/UNKNOWN/NO_ACCEPT; лимитированные in-memory повторы (max 3, 1s/3s) только для
доказанного transient-no-accept; без PII, без durable-очереди; сбой SMS не отменяет визит.
`SMS_FAILURE` (`SMS_REJECTED`/`SMS_OUTCOME_UNKNOWN`/`SMS_NOT_SENT`, `requires_review`) +
атомарный `operations.sms_alert_recorded` — один логический сигнал на SMS-операцию при
окончательном отказе/UNKNOWN/NOT_SENT (R-06 §6). Telegram-доставка: локальный worker
`READY→AUTHORIZED→ACCEPTED/REJECTED/UNKNOWN`, renderer только `{tenant_id,category,code,requires_review}`,
один физический send без retry, без второго send после crash/timeout, лимиты 10/мин на процесс
и 1/мин на tenant. Стартовый и периодический скан переводят незавершённый `AUTHORIZED`
в `UNKNOWN`, когда сеанс PostgreSQL отправителя освободил блокировку алерта.
Исходный срок хранения не меняется.

Для локального запуска с настроенной БД и Admin API задаются вместе `TELEGRAM_API_URL`
(`http://127.0.0.1:<port>` внешнего mock), `TELEGRAM_BOT_TOKEN` и `TELEGRAM_CHAT_ID`
(тестовые значения). Без этих переменных сигналы регистрируются в БД, но не отправляются.
Live Telegram API и независимый мониторинг остаются этапом 3.
