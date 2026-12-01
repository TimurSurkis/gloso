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

`domain/recovery.ts` + `application/recover-booking.ts` +
`infrastructure/database/booking-recovery-repository.ts` реализуют R-03
`recovery/check`/`resolve`. `check` под tenant lock проверяет версию/операцию,
на живом lease возвращает `OPERATION_IN_PROGRESS` без отмены запроса, после
истечения lease отзывает потерянного owner (PREPARED→`NEVER_AUTHORIZED` без
Calendar; AUTHORIZED→`UNCERTAIN` + `RECOVERY_REQUIRED`), затем делает **один**
read-only `inspectEvent` вне SQL-транзакции и сохраняет единственную
5-минутную проверку (`MATCHED`/`NOT_FOUND`/`MISMATCH`/`UNAVAILABLE`).
`resolve` заново сверяет gate version/operation/owner_version, срок проверки,
evidence source и dispatch shape, атомарно применяет
`CONFIRMED_CREATED`→`COMPLETED/BOOKED/HANDLED`+`BOOKING_CREATED` или
`CONFIRMED_NOT_CREATED`→`FAILED/REJECTED_NO_EFFECT/OPEN`+`ERROR`, освобождает
gate в `IDLE`, удаляет проверку и пишет `RECOVERY_RESOLVED` admin action.
`NOT_FOUND`/`MISMATCH`/`UNAVAILABLE` не освобождают gate; просроченные ссылки
дают минимальный `RECOVERY_REQUIRED` и `RECOVERY_REFERENCES_EXPIRED`.
Admin routes имеют отдельный лимит 10 запросов/минуту на tenant.

Живой Google Calendar adapter остаётся заблокирован V-02..V-06. Read-only
автосверка после UNKNOWN (сразу/1s/3s и один проход после рестарта), приём
`TERMINAL_NO_CREATE`/`MOCK_TERMINAL` и `DISPATCH_RESPONSE` evidence ещё не
реализованы; `DISPATCH_REVOKED`/`EVENT_READ` уже поддержаны. Перенос/удаление
не добавляются.
