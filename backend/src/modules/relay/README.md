# relay

Одна логическая заявка сотруднику по R-02/R-05, без подтверждения визита.
`calls` реализует durable claim/authorize/finalize первичной `RELAY_SMS`
операции: один ключ на разговор, `PENDING/PREPARED`, единственный
`PREPARED → AUTHORIZED`, `ACCEPTED_BY_PROVIDER` → `HANDLED` + `RELAY_SENT`,
`UNKNOWN` → `UNCERTAIN` без повторной отправки.

`domain/sms-port.ts` — чистый `SmsPort.send`: фиксированный получатель сотрудника
(из verified tenant config, не звонящий), sender profile, body только в памяти;
`ACCEPTED`/`REJECTED_TRANSIENT_NO_ACCEPT`/`REJECTED_PERMANENT_NO_ACCEPT`/`UNKNOWN`;
`UNKNOWN` не повторяется; нет durable-очереди; сбой SMS не отменяет созданный визит.
`application/dispatch-relay.ts` — `DispatchRelay`: claim→authorize→send(вне tx)→
finalize; ограниченный in-memory retry (max 3, задержки 1s/3s) только для
доказанного transient no-accept. `infrastructure/http-sms-port.ts` —
conservative `UNKNOWN`, таймаут 10s, без редиректов/SDK-retry, без PII.

`application/relay-sms.ts` формирует `intent/reason/visit_confirmed` и обязательные поля.
`domain/sms-body.ts` проверяет бюджет Body 1600 и оценивает сегменты
GSM-7/UCS-2 для обоих потоков без изменения текста. Ошибка отправки создаёт
безопасный сигнал `SMS_FAILURE`; содержимое не сохраняется. Реальный Twilio
SmsPort и фактические границы отправителя остаются V-05.
