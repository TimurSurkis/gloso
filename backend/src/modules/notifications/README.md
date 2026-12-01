# notifications

SMS сотруднику и безопасные Telegram-сигналы по R-02/R-06.
Будущие `domain`/`application` отделяют порты. Отправка — `relay` `DispatchRelay` + `SmsPort` (`HttpSmsPort`, conservative), отделяет
ACCEPTED/UNKNOWN/NO_ACCEPT; лимитированные in-memory повторы (max 3, 1s/3s) только для
доказанного transient-no-accept; без PII, без durable-очереди; сбой SMS не отменяет визит.
`SMS_FAILURE` (`SMS_REJECTED`/`SMS_OUTCOME_UNKNOWN`/`SMS_NOT_SENT`, `requires_review`) +
атомарный `operations.sms_alert_recorded` — один логический сигнал на SMS-операцию при
окончательном отказе/UNKNOWN/NOT_SENT (R-06 §6). Telegram-доставка сигналов — отдельно, не реализована.
