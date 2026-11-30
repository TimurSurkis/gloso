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

Нет архива содержания и долговечной SMS-очереди; полный SMS renderer
(`intent/reason/visit_confirmed`, лимит Twilio Body 1600) и `SMS_FAILURE`
technical alert — следующий инкремент. Реальный Twilio SmsPort заблокирован V-05.
