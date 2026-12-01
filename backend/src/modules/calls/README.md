# calls

Доверенный контекст, допуск, AI lifecycle и единственная первичная операция по R-01.
Provider IDs не берутся из LLM.
`domain/lifecycle.ts` монотонно объединяет AI-факты по сохраняемым часам/минутам.
`application/apply-ai-facts.ts` валидирует внутреннее technical evidence и
снимки Date inputs, округляет проверенные секунды через `access` и вызывает порт.
`PgCallLifecycleRepository` атомарно фиксирует session/usage/audit/gate/alerts.
Нет Express/Drizzle/SDK в domain/application.

`CallContextResolver` port + `PgCallContextResolver` (DB-backed server-side session binding, fail-closed;
поверх уже проверенного транспорта; НИКОГДА не доверяет `tenant_id`/`call_id`/`agent_id` из LLM JSON);
реальный production transport verifier (подписи провайдера) — V-02, не реализован; `LocalMockCallContextResolver`
только local-test. `domain/tool-request.ts` — чистый `INCOMPLETE_REQUEST`/D-078 missing-first scan + strict schema;
`application/tool-phone.ts` — E.164/+48/allowed-country (D-019).

`domain/admission.ts` и `application/admit-call.ts` реализуют внутренний новый
допуск: сначала tenant-specific readiness/holiday coverage, затем под общим
tenant lock повторная проверка lifecycle/config/pause/pilot/gates/usage.
`PgCallAdmissionRepository` ищет HMAC `(provider_profile_ref, admission_key)` по
всем retained поколениям `idempotency` keyring, создаёт `ADMITTED/PENDING/OPEN`
с `start_owner_token`, `expires_at=first_seen+168h` и `ai_deadline_at=
first_seen+max_ai_seconds`, занимает `call_gates.BUSY`; policy-отказ сохраняется
как durable `REJECTED/NOT_APPLICABLE` без gate, а unknown/erased/offboarding
tenant не создаёт строку. Повтор возвращает `ADMISSION_REPLAY` без нового
owner/gate/окна; `AI_BUSY`/`USAGE_UNRESOLVED` не обходят через активацию пилота.

L6 в том же admission: истёкший `ai_deadline_at` у `ADMITTED/ACTIVE` переводится
в `END_UNCONFIRMED`, gate остаётся `BUSY`, usage — `PENDING`, создаётся один
`AI_RECOVERY_REQUIRED/AI_END_UNCONFIRMED` alert. Доказанный конец с неизвестной
длительностью (`ENDED/PENDING`) и `usage_recovery_required` дают
`USAGE_UNRESOLVED` без оценочного/нулевого списания.

`domain/call-context.ts` — `CallContextResolver` port; local-mock-only
`infrastructure/local-call-context.ts` (Bearer 64-hex + X-Test-Call-Id, production
отклоняется, доверенный binding с сервера, не из JSON модели). Реальный verified
Twilio/ElevenLabs transport — V-02. 

`domain/operation.ts`, `application/manage-operation.ts` и
`PgCallOperationRepository` реализуют одну первичную операцию разговора
(`BOOKING`/`RELAY_SMS`). `claim` под tenant lock ищет стабильный operation key
(HMAC `idempotency` ключом, закреплённым за сессией), требует
`ACTIVE/CONNECTED` + `CONFIGURED`, создаёт `PENDING/PREPARED` с owner token,
переводит сессию `OPEN → IN_PROGRESS` и для BOOKING занимает `booking_gates.BUSY`
со стабильным `external_ref`. `authorize` — единственный CAS
`PREPARED → AUTHORIZED` (`dispatch_attempt=1`) с повторной проверкой
lifecycle/режима/config_version и живого gate; проигравший не вызывает
провайдера. `finalize` фиксирует `COMPLETED`/`FAILED`/`UNCERTAIN`: успех —
`HANDLED` и неистёкший аудит `BOOKING_CREATED`/`RELAY_SENT`, доказанный отказ —
`OPEN` с освобождением gate, неизвестный исход — `UNCERTAIN`, gate
`RECOVERY_REQUIRED` со ссылками и один `CALENDAR_RECOVERY_REQUIRED/
CALENDAR_OUTCOME_UNKNOWN` alert. Повтор того же финала — `REPLAY`, второй
стабильный ключ при `IN_PROGRESS/UNCERTAIN` — `PENDING_VERIFICATION`, после
`HANDLED` — `CALL_ALREADY_HANDLED`; `FAILED` освобождает возможность для другого
слота, но не для того же ключа. Провайдерский HTTP здесь не выполняется;
dispatch adapter — в `bookings`/`relay` вне транзакций.

Use cases не зарегистрированы в HTTP/main; identity/evidence должен предоставить
будущий verified resolver/adapter, не JSON модели. Нет HTTP admission/tools
routes, реального Twilio/ElevenLabs evidence,
metadata-only reconciliation, recovery check/resolve и provider verification.
Реальный provider adapter — V-02; локальный mock control plane — `infrastructure/mock-provider-*`.
