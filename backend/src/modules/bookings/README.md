# bookings

Единственный Calendar dispatch, gate и evidence-based recovery по R-02/R-03.
`calls` реализует durable claim/authorize/finalize первичной `BOOKING`
операции (owner/version CAS, `external_ref`, booking gate `BUSY → IDLE/
RECOVERY_REQUIRED`).

`domain/calendar-port.ts` — чистый `CalendarPort`: `readBusy`, `createEvent`,
`inspectEvent`; closed tagged unions; `UNKNOWN/UNAVAILABLE` консервативны;
Calendar **не** атомарный create-if-free; `MATCHED` только по id+маркерам
`gloso_protocol=booking-v1`/`gloso_operation=<operation_id>` + `confirmed`;
partial response без содержимого; `NOT_FOUND` не доказывает `CONFIRMED_NOT_CREATED`.
`application/dispatch-booking.ts` — `DispatchBooking`: claim(tx,commit) →
authorize(единственный CAS,tx) → повторная проверка busy (вне tx) → **максимум
один** `createEvent` (вне tx) → finalize(tx); `CREATED`→`COMPLETED/BOOKED`,
доказанный `REJECTED_NO_CREATE`→`FAILED/REJECTED_NO_EFFECT`, `UNKNOWN`→`UNCERTAIN`
без повторного insert; конфликт/недоступность до insert→`FAILED` без эффекта.

Адаптеры: `infrastructure/http-calendar-port.ts` (HTTP, таймауты 5/5/10s, нет
редиректов/SDK-retry, conservative `UNKNOWN`, без PII в ошибках), локальный
stateful mock control plane (`infrastructure/mock-provider-state.ts` +
`mock-provider-server.ts`, `npm run mock:provider`, только non-production, нет
durable-очереди; `MOCK_TERMINAL` отдельно, не для Admin).

Живой Google Calendar adapter остаётся заблокирован V-02..V-06. `recovery/check`
+ `recovery/resolve`, `booking_recovery_checks`, read-only автосверка (0/1/3s)
ещё не реализованы. Перенос/удаление не добавляются.
