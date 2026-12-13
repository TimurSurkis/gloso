# Проект HTTP API Gloso

Дата: 28 ноября 2026 г. Статус: **инженерный контракт R-05 v0.2, не готовая реализация**. Точные формы запросов/ответов — [библиотека JSON Schema 2020-12](spec-http-dto.schema.json), привязка к маршрутам — её `x-routes`; обязательная семантика/порядок проверок — ниже и в R-01–R-04. Это не OpenAPI, не endpoints/webhook-формат Twilio/ElevenLabs и не выполненная приёмка. Реальные адаптеры допускаются после проверок из [трекера](../trackers/track-backend-validation.md).

Реализация 30.11.2026: девять opt-in local Admin операций (create/read/PATCH,
services/schedule replacement, activate/pause, operations/audits)
доступны для [ручного curl/Postman теста](spec-local-admin-testing.md). Они используют
настоящую private PostgreSQL и synthetic fixture verifier, без provider dispatch.
Это не весь R-05: остальные Admin/provider routes остаются не подключёнными.
Реализация 30.11.2026 (Option A, шаг 1): HTTP Tools `POST /tools/context`, `POST /tools/bookings`, `POST /tools/relay`
+ `INCOMPLETE_REQUEST` (D-078) + `PgCallContextResolver` (server-side binding, V-02 production blocked; local-mock transport
non-production `TOOLS_MOCK_TOKEN`+`X-Test-Call-Id`); trusted context only.
Реализация 02.12.2026 (Option A, шаг 3a): `POST /tools/availability`, `relay_token`/`gloso:relay:v1`,
`RELAY_*`-основания `CALENDAR_UNAVAILABLE`/`UNKNOWN_SERVICE`/`NO_SLOTS` (с подписанным proof, без доверия словам LLM),
replay-lookup до проверки свежести proof для `/tools/relay` и истёкшего слота `/tools/bookings`,
`CALENDAR_UNAVAILABLE_BEFORE_CREATE` с relay_token, clamp expiry slot/relay token к expiry сессии. `BOOKING_SMS`,
полный Unicode/segment SMS renderer, production-live V-02 — по-прежнему шаг 3/блокеры.
Реализация 03.12.2026 (`BOOKING_SMS`, шаги 1–2 + dispatch/ответ): child-операция `BOOKING_SMS` (ключ только по
`parent_operation_id`, claim лишь для `COMPLETED BOOKED` того же tenant/call, один child на booking), отдельный
`finalize` child без изменения `handling_state`/gate родителя и с `SMS_FAILURE` на терминальный отказ/UNKNOWN,
канонический renderer Calendar-подтверждения (Europe/Warsaw, бюджет 1600 code points/UTF-16), отправка после
подтверждённого BOOKING (in-memory retry только transient no-accept) и `notification_status` в BOOKED/OPERATION_REPLAY
из проекции child. Calendar и Relay используют общий Body-бюджет и локальную
оценку числа сегментов GSM-7/UCS-2 без Smart Encoding. Реальная сегментация и
длина для выбранного отправителя остаются проверками V-05; production transport — V-02.

## 1. Общие правила

- JSON over HTTPS; строгая Zod-валидация, ограничение размера тела.
- Раздельная защита admin, tools и provider events. Admin-токен не передаётся агенту.
- Tenant и сессия определяются проверенным серверным контекстом. Произвольные `tenant_id`, `agent_id`, `call_id` в аргументах инструмента не дают полномочий.
- Возвращать минимальные коды ошибок, не тела/тексты провайдеров. Не логировать request/response body.
- `400` — форма входа, `401/403` — полномочия, `404` — недоступный ресурс в своём контексте, `409` — конфликт состояния, `429` — ограничения частоты, `503` — недоступность зависимости/готовности. Управляемый бизнес-исход может быть `200` с явным статусом.
- Статусы HTTP/business API не равны трём значениям аудита.

## 2. Административные операции

Заголовок `Authorization: Bearer <admin-token>`, только администратор Gloso. Токен — 32 криптографически случайных байта в виде 64 строчных hex-символов, отдельно от Tools/provider credentials; env/secret store. После проверки синтаксиса сравниваются 32-байтовые buffers через `crypto.timingSafeEqual`, без логирования. Ротация допускает максимум два заранее настроенных токена, проверяются оба без раннего выхода по совпадению. Это не новый клиентский вход/роль.

| Метод и маршрут | Назначение |
| --- | --- |
| `POST /admin/tenants` | Создать конфигурацию без автоматического запуска пилота |
| `GET /admin/tenants/:id` | Прочитать свою административную конфигурацию |
| `PATCH /admin/tenants/:id` | Режим, привязки, получатель; не подменять исходные ссылки незавершённой операции. Смена режима CALENDAR ↔ RELAY разрешена свободно в любой момент, не затрагивает существующие события Google Calendar и не сбрасывает RECOVERY_REQUIRED (D-071). |
| `PUT /admin/tenants/:id/services` | Проверяемое изменение каталога, без изменения чужих ID |
| `PUT /admin/tenants/:id/schedule` | Недельные интервалы, исключения и параметры поиска |
| `POST /admin/tenants/:id/pilot/activate` | Ручная однократная активация; повтор не начинает новый пилот |
| `PUT /admin/tenants/:id/admission` | `{expected_config_version, paused}`, без изменения срока/расхода |
| `GET /admin/tenants/:id/status` | Доступ, расход, активность и необходимость восстановления |
| `GET /admin/tenants/:id/operations` | Только разрешённое техническое состояние в срок хранения |
| `POST /admin/tenants/:id/recovery/check` | Запросить безопасную сверку неизвестного Calendar-исхода |
| `POST /admin/tenants/:id/recovery/resolve` | Защищённая ручная процедура по условиям восстановления, не слепой reset |
| `GET /admin/tenants/:id/audits` | Только неистёкшие минимальные проекции аудита |

`recovery/resolve` нельзя реализовать как безусловное присвоение `IDLE` по boolean-полю. Точные строгие DTO, версии bigint как десятичные строки, одноразовый серверный `check_id`, достаточные доказательства исхода и ошибки зафиксированы в [контракте R-03](spec-booking-recovery.md#10-точные-административные-dto). `check` принимает `{owner_version, operation_id}` (UUID либо null), `resolve` — `{owner_version, operation_id, check_id, outcome}` с явным `CONFIRMED_CREATED|CONFIRMED_NOT_CREATED`. Оба используют отдельный Admin token; ни 404, ни ручной boolean не разрешают отрицательный resolve. После потребления проверки повтор resolve возвращает 409, не новый эффект. Полный контракт по указанной ссылке обязателен, краткая запись здесь не является отдельной DTO-схемой.

Не добавляются endpoints оплаты, пополнения/продления, сброса минут, клиентского входа/OAuth, архива визитов/транскрипций, переноса/отмены или обычного каскадного удаления tenant.

Конфигурационные поля, schema расписания, пределы каталога и version-CAS определены в [R-04](spec-tenant-lifecycle.md). Сохранить неполную настройку можно, разрешить AI/Calendar без обязательных привязок — нельзя. OFFBOARDING/пустой UUID-якорь не восстанавливаются через PATCH/activate. Оффбординг вызывается внутренней административной служебной командой, не новым публичным DELETE/lifecycle endpoint. Точные обёртки/проекции и lifecycle-ответы — разделы 7–8 этого контракта.

## 3. Общий объект обращения (только память)

Форма общих полей на верхнем уровне bookings/relay, не разрешение хранить её:

```json
{
  "client_name": "<имя>",
  "contact_phone": "+48<9 цифр>",
  "vehicle": { "make": "<марка>", "model": "<модель>" },
  "problem_description": "<описание>"
}
```

Backend принимает любой валидный международный номер в формате E.164 (для Calendar и Relay). Локальный 9-значный номер без кода страны нормализуется с дефолтным кодом +48. Список разрешённых стран задаётся конфигурацией (по умолчанию открыт, под будущую Фазу 2). Телефон разбирается как целое поле, без извлечения номера из произвольного текста/добавочного extension; явный неверный контакт не подменяется Caller ID.

Фамилия и регистрационный номер не добавляются в обязательные поля. После ECMAScript trim: client_name 1–80 Unicode code points, contact_phone 1–32 до нормализации, vehicle.make 1–60, vehicle.model 1–80, problem_description 1–800; preferred_time.REQUEST.text 1–200. Unicode scalar values обязательны, непарные surrogate и C0/DEL запрещены; данные не транслитерируются/не обрезаются. Для телефонов обязательны библиотечная проверка/нормализация с полными metadata и политика стран D-019; regex схемы не доказывает валидность/владение/SMS-доступность.

### Неполные данные обращения (D-078)

Для `/tools/bookings` и `/tools/relay` после проверки полномочий отсутствие обязательных данных возвращается как HTTP `400` с кодом `INCOMPLETE_REQUEST` и списком `missing_fields`. Отсутствующие, `null`, пустые и состоящие только из пробелов обязательные текстовые значения считаются недостающими. Если отсутствуют несколько полей, возвращаются все обнаруженные недостающие поля, а не только первое.

Пример ответа (только фиксированные имена полей, без значений обращения):

```json
{
  "code": "INCOMPLETE_REQUEST",
  "missing_fields": ["contact_phone", "vehicle.model"]
}
```

Для объекта обращения разрешены имена `client_name`, `contact_phone`, `vehicle.make`, `vehicle.model`, `problem_description`. При отсутствии всего объекта `vehicle` перечисляются оба вложенных поля. Список также включает `slot_id` для бронирования или `preferred_time` для Relay, если соответствующее обязательное поле отсутствует. Отсутствующее пожелание времени не подменяется `ANY`. Неверный формат непустого поля — ошибка валидации, не причина молча заменить его или выполнить операцию.

При таком отказе Calendar/SMS не вызываются, намерение внешней операции не создаётся, booking gate не захватывается и возможность единственного результата разговора не расходуется. Ассистент может уточнить данные и повторить полный запрос в действующей сессии; backend не сохраняет частичную заявку для последующей сборки. Этот ответ не записывается как результат `ERROR` в аудите: если разговор закончился без операции, результат остаётся незаполненным по D-041. Тело запроса, значения полей и полный ответ в логи не попадают.

## 4. Инструменты агента

Используются POST endpoints. Доверенный контекст передаётся не в JSON-аргументах LLM, а через проверяемое session binding. Реальный способ ещё блокирует production; в локальных тестах допустим явно тестовый resolver, который невозможно включить в live-режиме. Формы указаны в JSON Schema, полномочия/подписи не выводятся из факта соответствия схеме.

### `POST /tools/context`

Тело ровно `{}`. Выход ToolContext: текущий mode, now с Warsaw-смещением, timezone, config_version, только enabled services, horizon/lead, handling_state, new_booking_allowed и relay_token либо null. Поля схемы обязательны, неприменимое nullable явно null. Возможность нового бронирования — подсказка текущего snapshot, не reservation. При IN_PROGRESS/UNCERTAIN/HANDLED она false, relay_token null. Нет tenant/call/provider IDs, контакта сотрудника, секретов или архива; показ услуг не является подтверждением выбранного визита.

### `POST /tools/availability`

Вход AvailabilityRequest: обязательные `service_id: UUID|null`, `range_start`, `range_end` и optional `limit` (1–20, default 5). Оба момента RFC3339 с явным offset/Z, не `-00:00`, end > start, интервал не более 367×24h. Поиск пересекается с реальным lead/horizon/расписанием; полностью прошедший/вне горизонта диапазон — 400 INVALID_REQUEST/OUT_OF_RANGE, не ложное NO_SLOTS. «Любое» означает явный допустимый диапазон, не выбор случайного визита.

Выход AvailabilityResult: SLOTS_AVAILABLE со слотами `{slot_id,start_at,end_at}`, `truncated` и `next_range_start` (null при полном ответе); NO_SLOTS с relay_token; RELAY_REQUIRED с reason/relay_token; PENDING_VERIFICATION либо CALL_ALREADY_HANDLED. При truncated=true next_range_start — конкретный первый ещё не возвращённый кандидат, следующий запрос использует его как нижнюю границу и прежний range_end; это новый поиск, не snapshot/резервирование. У NO_SLOTS действительно нет подходящих слотов в запрошенном пересечении, не просто достигнут limit. Слоты отсортированы по UTC-start, без повторов.

В RELAY_REQUIRED для WORKSHOP_RELAY_MODE/CALENDAR_RECOVERY_REQUIRED relay_token **null**: основание читается из текущего server state и не нуждается в signed proof. Для CALENDAR_UNAVAILABLE/UNKNOWN_SERVICE/NO_SLOTS обязателен token с соответствующим reason. Booking gate BUSY другой операции в CALENDAR не разрешает новый insert и возвращает PENDING_VERIFICATION до безопасного изменения состояния; не выдаёт ложное NO_SLOTS/передачу Relay. Это не очередь второго AI и не продолжение чужой первичной операции.

`service_id=null` означает, что услуга/комплекс каталога не идентифицированы: UNKNOWN_SERVICE, без произвольной диагностики/суммы. Переданный ненулевой ID обязан принадлежать tenant: отсутствующий/чужой — одинаковый 404 SERVICE_NOT_FOUND, не раскрытие каталога; отключённая своя услуга → UNKNOWN_SERVICE. При RELAY mode, recovery gate, неизвестной услуге чтение Calendar не требуется. При ошибке busy-read → CALENDAR_UNAVAILABLE, а не пустая занятость. Ошибка БД/непроверенный контекст/неполная конфигурация — технический отказ, не произвольный Relay.

### `POST /tools/bookings`

Вход: `slot_id` и объект обращения. Сервер проверяет контекст, подпись, срок, конфигурацию, услугу, график, доступность и единственный результат звонка. Значения времени не интерпретируются повторно из относительных слов.

Выход BookingResult: BOOKED с notification_status; SLOT_CONFLICT; STALE_SLOT; BOOKING_FAILED (доказанный окончательный отказ без создания); CALENDAR_UNAVAILABLE_BEFORE_CREATE с relay_token; RELAY_REQUIRED; PENDING_VERIFICATION; CALL_ALREADY_HANDLED; либо OPERATION_REPLAY по разделу 10. До подтверждённого прекращения прежнего действия отказ не выдаётся. Ни Google 409, ни timeout сами по себе не дают SLOT_CONFLICT/BOOKING_FAILED.

Ответ BOOKED допустим только для впервые полученного подтверждения создания текущей операции. PENDING_VERIFICATION не разрешает новый insert или дублирующий Relay. Повтор возвращает только OPERATION_REPLAY исходного действия без подтверждения изменённых аргументов. Время/контакт/текст/event ID в ответе не эхоятся и не сохраняются ради replay.

### `POST /tools/relay`

Вход RelayRequest: общие поля, preferred_time как `{kind:"ANY"}` либо `{kind:"REQUEST",text}`, обязательный intent `NEW_REQUEST|RESCHEDULE_REQUEST|CANCEL_REQUEST` и optional relay_token (default null). Нет клиентского `reason`, целевого номера сотрудника, tenant/call ID или ID существующего визита. Preferred time остаётся в памяти/SMS, не в БД. «Любое» не приравнивается к отсутствующему ответу. Missing intent — обычная REQUIRED-ошибка технического поля после проверки всех обязательных данных D-078, не синтез NEW_REQUEST.

Выход RelayResult: RELAY_ACCEPTED_BY_PROVIDER с серверным reason и `visit_confirmed:false`, RELAY_FAILED, PENDING_VERIFICATION, CALL_ALREADY_HANDLED либо OPERATION_REPLAY. Принятие не означает доставку/подтверждение визита. После успеха другое независимое действие в разговоре запрещено; изменение intent/телефона/текста не начинает новую отправку. Правила reason/проверки основания — раздел 9.

## 5. Нормализованные события и допуск

Слой провайдеров вызывает внутренние сценарии:

- `admitCall(trustedIdentity)` — до подключения AI; на целевом маршруте Twilio вызов завершается до выдачи `<Connect><Stream>`, а голосовой модуль проверяет привязку открытого потока к этому допуску ([D-081](spec-voice-runtime.md#1-маршрут-звонка));
- `confirmAiConnected(trustedEvent)` — подтверждение фактического AI-подключения, не равное разрешению допуска;
- `completeCall(trustedEvent)` — длительность/однократный расход/закрытие активности;
- подтверждение статуса SMS — только если реальный контракт Twilio позволяет достоверную привязку.

`completeCall` раздельно фиксирует факт завершения AI и достоверность AI-секунд. Внутренние `ai_state`, `usage_state`, `handling_state`, причина `USAGE_UNRESOLVED` для нового допуска и безопасные повторы определены в [контракте состояний](spec-call-operation-state.md). Это не новые публичные endpoints оплаты/возврата или слепого reset. Повтор admission не является командой второй регистрации AI, завершённая сессия не начинает новое обращение.

Локальный тестовый HTTP transport включается через `MOCK_CALL_EVENTS_TOKEN` (64 строчных hex-символа, отдельный от Admin/Tools), loopback `MOCK_PROVIDER_URL` и настроенные локальные БД/подготовку ключей/Admin. Запросы — `POST`, `Authorization: Bearer …`, строгий JSON до 2 KiB. Используется профиль `mock`; обе ссылки — фиктивные `provider_call_ref: "mock-call-<UUIDv4>"` и `provider_ai_ref: "mock-ai-<UUIDv4>"`. Даты передаются как UTC ISO 8601 с миллисекундами.

| Путь под `/internal/test/calls` | Поля помимо двух provider refs |
| --- | --- |
| `/admit` | `tenant_id`, `occurred_at` (возраст не более 5 минут, проверяется снова под tenant-lock). При новом допуске привязка записывается вместе с сессией; `call_id` возвращается для последующих событий. |
| `/connected` | `call_id`, `started_at` |
| `/complete` | `call_id`, `presence`, `ended_at` (или `null`); только для `CONNECTED` также `started_at` и `ai_seconds` (число либо `null`) |

`/connected` и `/complete` разрешают идентичность через живую серверную привязку и не создают новую сессию. Повтор возвращает `REPLAY`, конфликт финала — `409 FINAL_CONFLICT`, неизвестная или истёкшая привязка — `404 CALL_UNAVAILABLE`. Transport **не существует в live-конфигурации**. Фактические публичные callback routes и подписи задаются отдельными provider adapters после проверки примеров событий.

Аутентификация события не делает всю его форму разрешённой к хранению. Нельзя сохранять сырой body ради последующей перепроверки. Публичный механизм подписи Twilio и callback-контракты прочитаны 28.11.2026, но их реализация/настройка и защита от replay не испытаны. Для ElevenLabs полный GET разговора и стандартные audio/transcription post-call webhooks не подходят по D-006; metadata-only кандидат и оставшиеся проверки описаны в [ревью](../trackers/track-backend-readiness.md#3-что-установлено-по-публичным-контрактам).

Порядок валидации, форма верхнеуровневого объекта и безопасные ошибки полей — разделы 3, 10, 12 и [инженерный базис](spec-local-core-contracts.md#4-dto-безопасные-ошибки-и-порядок-валидации). Schema library описывает только нормализованный Gloso transport, не формат реальных callback.

## 6. Health и администрирование данных

`GET /health/live` → 200 `{live:true}`. `GET /health/ready` → 200 `{ready:true}` либо 503 `{ready:false}`. Нет body/query, секретов, tenant-конфигурации и причин с provider payload. Readiness false до обязательной стартовой очистки/проверки БД и при невозможности гарантировать допуск.

Аудит читается с фильтром срока непосредственно в запросе; pagination не становится постоянным экспортом содержания. Полные технические тела операций/провайдеров не предоставляются ни через «debug», ни через status.

## 7. Точные Admin DTO и версии

В JSON Schema все `$defs` с type object закрыты `additionalProperties:false`; optional означает только отсутствие указанного входного поля, не произвольные поля. На выходе перечисленные required-поля всегда присутствуют, null не подменяется 0/пустой строкой. UUID — канонические строчные hex с дефисами. Decimal — строка `0|[1-9][0-9]*` в диапазоне PostgreSQL int64 0..9223372036854775807; **format `int64-decimal` — обязательный custom refinement**, не только maxLength. Имена/телефоны нормализуются до проверки пределов, generic типовые coercion (`"false"`→false, true→1, `"60"`→60) запрещены. JSON numbers с математически целым значением допустимы для integer, но не bigint-версий.

| Маршрут | Тело / результат | Дополнительная семантика |
| --- | --- | --- |
| POST tenants | CreateTenant → 201 TenantCreated либо 200 TenantCreateReplay | Требует Idempotency-Key раздела 8; только display_name/mode обязательны, остальные ConfigChanges optional. Привязки отсутствуют по умолчанию (null), max AI=180, страны=null; paused=false, Warsaw, закрытое расписание/прочие defaults R-04, пустой каталог. Создание не включает пилот |
| GET tenant | Нет body/query → TenantView | Полная разрешённая конфигурация и каталог (до 200, включая disabled), не history/diff/секреты. OFFBOARDING читается только до erase_after; пустой/просроченный якорь → 404 TENANT_NOT_FOUND |
| PATCH tenant | PatchTenant `{expected_config_version,changes}` → TenantView | Непустой patch только ConfigChanges. Нет lifecycle/дат/usage/пилотных лимитов/schedule/pause; для resource/profile оба ключа обязательны вместе и оба null либо оба непустые. Principal/unique/verifier guards R-04 обязательны |
| PUT services | ReplaceServices `{expected_config_version,services}` → TenantView | Все поля элемента обязательны; id=null просит новый server UUID, id=UUID обновляет только свой. Дубликат ID → INVALID_REQUEST/DUPLICATE, чужой/неизвестный ненулевой ID → 404 SERVICE_NOT_FOUND, не создание с присланным ID. Пропущенные услуги отключаются. Лимит 200 проверяется на итоговом сохранённом каталоге |
| PUT schedule | ReplaceSchedule → TenantView | Полная замена schedule и пяти числовых/holiday-полей схемы, не JSON Merge Patch; оба parser/domain и version-CAS R-04. Partial input не заменяется defaults |
| POST pilot/activate | ExpectedVersion → PilotActivation | При первом запуске CONFIGURED, полная конфигурация и ожидаемая версия; `status=ACTIVATED`, даты/40 минут R-01/D-076. Уже активированный CONFIGURED → ALREADY_ACTIVATED с **прежними** датами/текущим расходом, даже при устаревшей expected-версии, без нового пилота. CONFIGURED/полнота — отдельно от работающего live-адаптера; live без проверки маршрута не включается |
| PUT admission | SetAdmission `{expected_config_version,paused}` → AdmissionUpdate | Меняет только pause, config_version при реальном изменении +1. Не снимает gate, не меняет даты/минуты/текущий AI. Это точная обёртка прежнего `{paused}` |
| GET status | Нет body/query → TenantStatus | Только CONFIGURED/OFFBOARDING до expiry конфигурации; нет provider refs, владельцев, lease, call ID, содержимого обращения |
| GET operations | ListQuery → OperationPage | Только разрешённые технические поля Operation и строки `expires_at > current DB time`; нет ключей/HMAC/provider IDs/calendar/call/audit linkage или времени визита |
| POST recovery/check, resolve | RecoveryCheck / RecoveryResolve → RecoveryChecked / RecoveryResolved | Полностью сохраняются [DTO/предикаты R-03](spec-booking-recovery.md#10-точные-административные-dto), включая одноразовое evidence и 409 повторного resolve |
| GET audits | ListQuery → AuditPage | Доступен и для пустого ещё существующего UUID-якоря; только Audit projection из схемы. Нет точных created_at/updated_at, исходного call ID, операции или служебных encryption-полей. При невозможности достоверно расшифровать/проверить страницу — 503 DEPENDENCY_UNAVAILABLE без частичного ответа |

Все изменяющие конфигурацию маршруты кроме идемпотентного повтора activate требуют expected_config_version. Конфликт — 409 ConfigConflict `{code:"CONFIG_VERSION_CONFLICT",config_version:<актуальная строка>}`, без конфигурационного snapshot. Нормализованный no-op с **актуальной** версией не увеличивает версию; повтор со старой версией обычно 409, не обещание идентичного ответа. Ошибка проверки ресурса — 409 RESOURCE_NOT_VERIFIED (UNKNOWN) либо 503 DEPENDENCY_UNAVAILABLE (UNAVAILABLE), duplicate binding — 409 RESOURCE_IN_USE, конфликт смены исходного ресурса — 409 RESOURCE_CHANGE_BLOCKED. После ошибки нет частичного сохранения.

OFFBOARDING: read/status/operations/recovery/учёт доступны только в своих исходных окнах; конфигурационные mutation и activate → 409 TENANT_NOT_SERVICEABLE. После erase_after конфигурация не читается независимо от worker; мутации/операционные read/recovery → 404 TENANT_NOT_FOUND, а audits продолжает фильтр неистёкшего аудита существующего якоря. Нет фиктивной конфигурации/gate IDLE, обратного upsert или нового lifecycle endpoint.

TenantStatus — согласованный snapshot БД, не команда допуска. pilot.usage_unresolved = persistent usage flag **или** наличие ENDED/PENDING сессии. Admission.allowed=true тогда и только тогда, когда blockers пусты и локальная готовность обеспечена; блокеры в фиксированном порядке enum из схемы. Активный AI даёт AI_BUSY, минимальный call recovery — CALL_RECOVERY_REQUIRED; booking RECOVERY_REQUIRED **не блокирует AI**, поскольку новые обращения допустимы через Relay. При недоступной БД/readiness → 503, не выдуманный нулевой usage. Разные непроверенные live-возможности не объявляются рабочими одним allowed snapshot.

Process readiness не равен готовности каждой сохранённой частичной конфигурации: новый незаполненный tenant не выключает остальных. Tenant-specific недоступность holiday coverage/адаптера даёт 503 DEPENDENCY_UNAVAILABLE в status/допуске этого tenant, не добавляет скрытый десятый blocker и не возвращает allowed=true при неизвестном результате. Глобальные ошибки БД/схемы/startup cleanup по-прежнему блокируют readiness; разные tenant не обходят общую недоступность хранилища.

Pilot activation не меняет config_version, поскольку меняется pilot_usage, а не настройки; возвращается актуальная версия конфигурации. Повтор не обнуляет used_minutes и не снимает usage_unresolved. ServiceWrite новых строк с id=null не имеет собственной автоматической дедупликации после смены версии: при потере PUT-ответа клиент сначала GET и сопоставляет полученные server IDs, не пересылает «новые услуги» с новой версией вслепую.

## 8. Безопасный повтор POST создания мастерской

Обязательный административный `Idempotency-Key: <issued_at_unix_seconds>:<random_uuid_v4>` (до 64 ASCII-байт) не является токеном полномочий. Для нового ключа issued_at не старше 300 секунд и не более чем на 30 секунд в будущем по времени БД. Повтор существующего ключа возможен в исходном окне до 7×24h от первого commit, без продления. Не применять ключ создания tenant к Tools/операциям звонка.

Проверки authentication/body schema выполняются до lookup. Сохраняется только SHA-256 с доменным разделением `admin:create-tenant:v1` от этого случайного технического ключа, server tenant UUID, код CREATED/RETIRED и исходные технические границы срока; не hash/snapshot/полный ответ конфигурации. Это краткоживущая служебная запись **R-06**, а не пользовательский аудит/4-й outcome. При повторе изменённого валидного body возвращаются CREATE_REPLAY и исходный UUID, **новые настройки не применяются**. Ответ не содержит «повторно созданной» конфигурации/version=0.

Read-only проверка кандидатов ресурсов выполняется вне транзакции. В короткой commit-транзакции повтор lookup/проверки свежести, атомарное создание UUID/config/default state и записи CREATED с unique по digest ключа. Параллельный loser откатывает **весь** свой draft и возвращает CREATE_REPLAY после чтения победившей записи; cached replay не блокирует/обновляет конфигурацию прежнего tenant. Точный порядок locks/UNIQUE и tombstone-схема фиксируются совместно с R-06; новый протокол не разрешает удерживать SQL-lock во время HTTP проверки ресурса. Отдельного долговечного PENDING/очереди с body нет. Невалидный/неверифицированный запрос не резервирует ключ и не создаёт tenant.

После окончательного стирания конфигурации R-04 запись ключа, если её исходное окно ещё живо, переводится в RETIRED **с tenant_id=null**, без ссылки на якорь/старую конфигурацию. Повтор → 409 IDEMPOTENCY_KEY_CONSUMED, не новый tenant; технический tombstone удаляется по прежнему expiry. Это позволяет раннее стирание без восстановления данных/случайного повтора POST. После удаления записи неизменный старый ключ уже не проходит правило свежести → 409 IDEMPOTENCY_WINDOW_EXPIRED. Отсутствующий ключ → 400 IDEMPOTENCY_KEY_REQUIRED; неверная форма → 400 INVALID_REQUEST с field=headers, INVALID_FORMAT. Нет бессрочной дедупликации или предотвращения намеренного нового создания администратором с совершенно новым ключом после удаления идентифицирующих данных.

Точная SQL/ретенция служебной записи, порядок UNIQUE/rollback loser и её включение в offboarding-транзакцию — [R-06](spec-audit-and-service-state.md#5-явное-служебное-состояние); реализация не должна создавать скрытую таблицу/JSON с конфигурацией вместо этого контракта. Административная история содержит только разрешённый факт committed изменения, не snapshot/изменённый body.

## 9. Основание Relay и уведомление сотруднику

Первичная возможность разговора проверяется **до** выдачи Relay-основания/нового SMS: уже обработан → CALL_ALREADY_HANDLED, выполняется/неизвестен исход → PENDING_VERIFICATION. Никакой reason/intent не обходит это правило.

| Условие нового Relay | Канонический reason | Источник |
| --- | --- | --- |
| intent=RESCHEDULE_REQUEST | RESCHEDULE_REQUEST | Заявка на обратную связь сотрудника, не изменение визита; Calendar/OTP не вызываются |
| intent=CANCEL_REQUEST | CANCEL_REQUEST | Аналогично, отмена не подтверждается |
| NEW_REQUEST, текущий mode=RELAY | WORKSHOP_RELAY_MODE | Текущая серверная конфигурация |
| NEW_REQUEST, mode=CALENDAR, booking RECOVERY_REQUIRED | CALENDAR_RECOVERY_REQUIRED | Текущий gate, не флаг из JSON модели |
| NEW_REQUEST, Calendar-read доказанно недоступен **до insert** | CALENDAR_UNAVAILABLE | Подписанный backend relay_token из availability/известного отказа до создания |
| NEW_REQUEST, service_id=null/своя услуга отключена | UNKNOWN_SERVICE | Relay token из availability; backend не придумывает услугу/длительность |
| NEW_REQUEST, подходящих слотов в запрошенном диапазоне нет | NO_SLOTS | Relay token NO_SLOTS из фактически выполненного поиска |

Порядок определения — строки сверху вниз. Для последних трёх причин без свежего корректного relay_token → 409 RELAY_CONTEXT_REQUIRED; произвольного reason/слова «календарь не работает» в problem_description недостаточно для такой классификации. Для mode/recovery/переноса/отмены токен не обязателен: основание проверяется заново, чтение Calendar ради переноса/отмены не производится. Текущая неполнота конфигурации/БД не превращается молча в основание Relay.

Relay token — stateless HMAC-ссылка раздела 11: version, tenant/call context, config_version, **одна из трёх** причин CALENDAR_UNAVAILABLE/UNKNOWN_SERVICE/NO_SLOTS, issued_at и expires_at; domain и kid защищены форматом подписи, не добавляются произвольными JSON-полями. Default TTL 5 минут, не позднее expiry сессии; это не резервирование/доказательство по всем будущим диапазонам. Выдача токена не меняет OPEN и не сохраняет заявку/диапазон/имя/телефон/пожелание/slot_id в БД. После изменения конфигурации требуется новое актуальное основание; повтор уже существующей операции ищется до проверки свежести токена. Context выдаёт relay_token только когда enabled каталог пуст в CALENDAR без более приоритетной причины: UNKNOWN_SERVICE; для остальных динамических причин требуется availability. Допустимые возможности всегда перепроверяются при действии.

Сотрудник должен получить смысловые признаки `intent`, канонический reason, `visit_confirmed=false`; при CALENDAR_RECOVERY_REQUIRED — обязательность ручной проверки календаря, при переносе/отмене — отсутствие выполненного изменения/OTP. Это требования к SMS renderer, не голосовой промпт/обещание доставки. Признаки/содержимое живут в памяти; исходный reason не копируется в аудит/долговечный payload операции и не выдумывается заново при replay.

Перед новым RELAY_SMS полностью сформированный текст проверяется на предел Twilio Body **1600 Unicode code points и 1600 UTF-16 units** (консервативно оба), включая технические подписи/имя/контакт/автомобиль/проблему/пожелание. Нельзя молча обрезать обязательные данные или разделить одну заявку на независимые SMS-операции. Не помещается → 400 INVALID_REQUEST, field=$, MESSAGE_TOO_LONG, без намерения/dispatch; поля можно уточнить/сократить и повторить полный запрос. Для BOOKING слишком длинное/сбойное последующее уведомление не отменяет созданный визит: NOT_SENT/FAILED и безопасный технический сигнал. Реальная сегментация/учёт символов/отправитель всё ещё проверяются V-05; это инженерный предохранитель, не доказательство доставки.

## 10. Повторы Tools и неизвестный исход

Порядок: ограничить/разобрать JSON → authentication/trusted binding → все missing_fields D-078 → strict schema/нормализация/форматы → подпись/принадлежность slot/relay token → поиск существующего стабильного operation key под tenant-lock → только при отсутствии записи проверка свежести/активности/config/режима/основания и новая операция.

Для нового действия требуется ACTIVE/CONNECTED сессия в исходном окне и CONFIGURED tenant. ADMITTED/END_UNCONFIRMED/ENDED/REJECTED не разрешают новый action: 409 CALL_NOT_ACTIVE; истёкший/удалённый call context → 410 CALL_CONTEXT_EXPIRED, без upsert/нового окна. Даже существующий ACTIVE разговор не получает новую операцию после OFFBOARDING. Административная pause или истечение пилота/минут **не** запрещают инструменты уже допущенного активного разговора сами по себе (D-035/D-061). Ранее начатая операция завершается по своему протоколу независимо от новых действий.

Неподписанный/изменённый токен или несовпадение tenant/call binding → 403 FORBIDDEN, без отражения payload. Истёкший подписанный slot token может только найти существующий ключ; при отсутствии операции — STALE_SLOT, без новой строки/insert. Невалидные новые персональные поля по-прежнему дают валидационную ошибку до replay: это не повод выполнять действие.

**Любое** совпадение прежнего BOOKING/RELAY ключа возвращает OperationReplay: `{status:"OPERATION_REPLAY",result_scope:"ORIGINAL_OPERATION",operation_kind,operation_status,result_code,notification_status}`. Ни исходный payload, ни его hash не хранятся/не сравниваются. Следовательно, backend не может подтвердить, что изменённые контакт/текст/пожелание совпадают с исходными: envelope **никогда не подтверждает их выполнение** и не содержит новых времён/контактов. Для BOOKING ключ только call+service+UTC start/end, для Relay один ключ на call вне зависимости от intent/текста. См. [R-02](spec-call-operation-state.md#6-одна-первичная-операция-разговора).

Если совпадения нет, HANDLED → CALL_ALREADY_HANDLED, IN_PROGRESS/UNCERTAIN → PENDING_VERIFICATION без новой BOOKING/Relay; после подтверждённого отсутствия эффекта другой слот может занять OPEN. FAILED прежнего ключа не отправляется повторно. Повтор Relay после отказа тоже не создаёт новый независимый send; допустимые 1/3-секундные повторы принадлежат прежнему живому workflow.

Notification projection BOOKING: PENDING child→PENDING, COMPLETED→ACCEPTED_BY_PROVIDER, UNCERTAIN→UNKNOWN, FAILED/NOT_SENT→NOT_SENT, иной FAILED→FAILED. При отсутствии child и неизвестной жизнеспособности прежнего workflow → UNKNOWN, не «уведомление точно не отправлено»; впервые ещё выполняющийся workflow может вернуть PENDING. В OperationReplay notification_status не-null только для COMPLETED BOOKING; для отказа/Relay null. COMPLETED BOOKING/RELAY дают только BOOKED/ACCEPTED_BY_PROVIDER соответственно; неизвестный исход не маскируется FAILED. Реальные delivery callback могут уточнять эксплуатационную диагностику, но HTTP первого релиза не обещает DELIVERED и не разрешает resend по undelivered.

Допустимые result_code синхронны SQL и выходной схеме: PENDING/UNCERTAIN → null либо PENDING_VERIFICATION; COMPLETED BOOKING → BOOKED, COMPLETED SMS → ACCEPTED_BY_PROVIDER; FAILED BOOKING → null/SLOT_CONFLICT/STALE_SLOT/CALENDAR_UNAVAILABLE_BEFORE_CREATE/REJECTED_NO_EFFECT; FAILED SMS → null/REJECTED_NO_EFFECT/NOT_SENT. null в FAILED — отсутствие уточняющего кода при **доказанном отсутствии эффекта**, не неизвестный исход. Success code в FAILED/PENDING запрещён. Operation projection требует parent_operation_id только у BOOKING_SMS; replay этого child как независимой операции невозможен. Схема также проверяет связь truncated/next_range_start; при truncated=true это конкретный следующий ещё не возвращённый допустимый UTC-start до прежнего range_end, а не произвольное время после горизонта.

## 11. Токены и пагинация без архива

Собственные stateless ссылки slot/relay/cursor используют `kid.base64url(canonicalJSON).base64url(HMAC-SHA256)` с доменным разделением `gloso:slot:v1`, `gloso:relay:v1`, `gloso:cursor:v1`; kid/версия/все поля включены в MAC, фиксирован один алгоритм, decoded tag ровно 32 байта, constant-time comparison. Нет клиентского alg, произвольного key URL или доверия к base64 без подписи. Payload имеет strict фиксированную форму; JSON не содержит дубликатов ключей. Ключи в secret store, не в БД/ответах. Wire limits Token/SlotToken — из схемы, payload тоже ограничивается размером и валидируется после проверки подписи.

Точная строка MAC — UTF-8 `domain + ":" + kid + "." + encoded_payload`. Canonical JSON для этих плоских ASCII payload: ключи отсортированы по ASCII, компактный UTF-8 без пробелов, integers — decimal без exponent/fraction, строки — JSON без необязательного escaping ASCII. Проверяются совпадение с повторной канонизацией и строгая схема, а не только успешный JSON.parse. Это не JWT с договариваемым алгоритмом и не hash содержимого обращения.

Slot payload: `{version:1,tenant_id,call_id,service_id,start_at,end_at,config_version,issued_at,expires_at}`; start/end — UTC instants, default TTL 15 минут и не позднее call expiry, согласно R-01/R-04. Relay payload указан в разделе 9. Cursor payload: `{version:1,resource:"operations"|"audits",tenant_id,last_id,limit,issued_at,expires_at}`; last_id — только UUID строки, не точное время/содержимое аудита. У **всех трёх payload** issued_at/expires_at — целые Unix seconds (0..253402300799), expiry > issued_at; граница исходной строки округляется вниз до секунды, не вверх. Формы SlotPayload/RelayPayload/CursorPayload — в схеме; допустимые возраст/TTL/refinements проверяются отдельно. Base64url канонический, без padding; decode+re-encode обязан совпасть, включая tag, во избежание альтернативных wire-представлений. Key ID берётся из MAC-protected wire prefix, не дублируется незаметно в JSON. Slot/relay verification keys сохраняются до конца исходного окна call для безопасного replay, не только на TTL нового действия. Cursor keys — на его ограниченный TTL; точная ротация секретов совместно с R-06.

GET operations/audits принимает только `limit` (строка 1..100 без leading zeros, default 50) и optional cursor; дубли query-параметров/неизвестные ключи запрещены. Стабильный порядок — **возрастание случайного UUID**, не обещание хронологии. Keyset `id > last_id`, tenant scope и `expires_at > current DB time` повторяются на каждой странице; берётся limit+1 для next_cursor. Audit hour может поздно уточниться, поэтому он не используется как mutable sort key. Нет OFFSET/total, фильтров по телефону/времени визита/исходным ID и выгрузки сохранённых заявок.

Cursor TTL до 15 минут и не позднее expiry последней возвращённой строки; query limit/resource/tenant должны совпасть с подписанными. Для следующей страницы клиент сохраняет тот же limit. Неверная подпись/область/limit/форма/истёкший cursor → 400 INVALID_CURSOR без эха. Удаление строк не заставляет backend их восстанавливать; cursor не является SQL snapshot. Повтор страницы может видеть поздние изменения/удаления, пропуск новых случайных UUID до last_id допустим; для свежего просмотра начинается новая пагинация. Курсоры/slot/relay tokens не сохраняются в логах/состоянии/метриках, наличие у клиента уже полученной ссылки не продлевает хранение/чтение БД.

## 12. Transport, ошибки и пределы

- Собственные production endpoints: HTTPS (локальный mock transport может использовать HTTP на loopback); JSON `application/json` UTF-8, optional `charset=utf-8`. Неподдержанный MIME/Content-Encoding → 415 UNSUPPORTED_MEDIA_TYPE, сжатые тела не принимаются. GET body запрещён. Все ответы, включая ошибки/страницы/health, `Cache-Control:no-store`, JSON content type; нет cookie-auth, permissive CORS, payload/query/access логов. Автоматические ETag/conditional 304 отключены, config-CAS использует только описанную expected_config_version, не неявный If-Match.
- Максимум body: Tools 16 KiB (context 2 KiB), Admin create/patch/services/schedule 512 KiB, admission/activate/recovery 2 KiB; превышение — 413 PAYLOAD_TOO_LARGE, включая chunked и неверный Content-Length. JSON nesting ≤12, повторные ключи на любом уровне/невалидный Unicode/необъектный root → 400 INVALID_REQUEST без фрагмента parser error. Query ≤4 KiB, headers ≤16 KiB; malformed/over-limit transport не достигает внешних действий. Шлюз может отклонить некорректный HTTP до JSON-ответа; его ошибки/логи также не содержат payload.
- Header/body read budgets 10/5 секунд, общий локальный controller budget 30 секунд — инженерные значения. Timeout/обрыв клиента **не** освобождают gate и не доказывают отказ провайдера; workflow продолжает только безопасную ограниченную обработку/фиксацию. До dispatch возвращается 503 при технической невозможности; после возможного эффекта без достоверного исхода — PENDING_VERIFICATION, если ответ ещё можно отправить. Уже подтверждённый BOOKING остаётся BOOKED с отдельным notification_status, не превращается в неизвестное создание из-за задержки SMS. Меньший реальный tool timeout проверяется V-02, не изменяет идемпотентность.
- Rate limits без Redis: Admin 60 запросов/60 секунд на настроенную административную identity на процесс; recovery дополнительно 10/60 секунд на tenant по R-03; Tools 120/60 секунд на проверенный call на процесс; неаутентифицированные запросы 30/60 секунд на проверенный transport IP на процесс. `429 {code:"RATE_LIMITED"}`, целый Retry-After 1..60. In-memory keys очищаются после окна, call-bucket не переживает исходный expiry сессии и не продлевается replay; эти предохранители не являются межпроцессными лимитами/источником допуска. Общий ingress limit/реальный trusted proxy allowlist проверяются при развёртывании, X-Forwarded-For не принимается вслепую.
- Tools production auth определяется проверенным CallContextResolver/адаптером V-02, а не предполагаемым SDK header. Для **только локального mock**: отдельный `Authorization: Bearer <64-hex mock token>` и `X-Test-Call-Id: <fixture UUID>`; production отклоняет такой transport/test headers и mock adapters. tenant/call/agent из JSON не выбирают полномочия. Provider Events не наследуют эти формы/подписи; сырые реальные webhook не публикуются как собственный DTO.

Ошибка INCOMPLETE_REQUEST содержит все missing_fields в порядке enum схемы (для конкретного маршрута только применимые), не значения/первые N полей. Отсутствующий/null vehicle перечисляет make/model; vehicle неверного непустого типа даёт INVALID_TYPE после поиска прочих missing. Preferred REQUEST без/с пустым text → preferred_time.text, отсутствующий preferred_time → preferred_time; kind неизвестен → INVALID_FORMAT, не ANY. Отсутствующее техническое intent не добавляется к согласованному списку D-078: INVALID_REQUEST/REQUIRED после всех недостающих данных обращения.

INVALID_REQUEST: `{code,invalid_fields:[{field,code}]}` до 32 уникальных фиксированных путей/кодов; полные ошибки Zod/значения/сырые имена неизвестных полей не возвращаются. Unknown keys → только `{field:"$",code:"UNKNOWN_FIELDS"}`; технические header/query/root ошибки используют фиксированные headers/query/body/$, массивы — `services[].id` и аналогичные пути из схемы без произвольных индексов/ключей. Если одновременно есть missing и другие ошибки — сначала полный INCOMPLETE_REQUEST по D-078, затем при полном запросе остальные ошибки; размер/JSON/authentication проверяются раньше.

| HTTP | Разрешённые ошибки |
| --- | --- |
| 400 | IncompleteRequest/InvalidRequest; IDEMPOTENCY_KEY_REQUIRED; INVALID_CURSOR |
| 401 / 403 | UNAUTHORIZED (нет/неверны credentials); FORBIDDEN (неверный scope/token/binding), без подробностей |
| 404 | TENANT_NOT_FOUND / SERVICE_NOT_FOUND, одинаково для чужого/недоступного ресурса; неизвестный route — NOT_FOUND, без echo URL |
| 405 | METHOD_NOT_ALLOWED на известном path, стандартный Allow, без автоматического добавления DELETE/новых функций |
| 409 | ConfigConflict; RecoveryConflict по R-03; CALL_NOT_ACTIVE, TENANT_NOT_SERVICEABLE, CONFIGURATION_INCOMPLETE, RESOURCE_IN_USE, RESOURCE_NOT_VERIFIED, RESOURCE_CHANGE_BLOCKED, RELAY_CONTEXT_REQUIRED, IDEMPOTENCY_KEY_CONSUMED, IDEMPOTENCY_WINDOW_EXPIRED |
| 410 | CALL_CONTEXT_EXPIRED, без восстановления technical state |
| 413 / 415 / 429 | PAYLOAD_TOO_LARGE / UNSUPPORTED_MEDIA_TYPE / RATE_LIMITED |
| 503 | DEPENDENCY_UNAVAILABLE; health/ready отдельно `{ready:false}` |
| 500 | INTERNAL_ERROR, только фиксированный код, без stack/provider payload |

Простые ошибки — строго `{code}`; исключения только InvalidRequest/IncompleteRequest/ConfigConflict/RecoveryConflict со схемой выше. После потенциального внешнего эффекта 500/503/HTTP timeout не интерпретируются клиентом как «ничего не случилось»: повтор идёт через тот же стабильный ключ, не новый slot/Relay. На стороне backend нельзя заменить неизвестный исход ERROR/FAILED ради HTTP-кода. Выходные DTO тоже проходят explicit allowlist/schema, ORM/SDK-объект не сериализуется напрямую.

## 13. Границы schema validation и локальные сценарии

JSON Schema фиксирует структуру всех 18 собственных method/path, request/query и success projection, а также error DTO. Она **не проверяет** секреты, token MAC, реальную E.164-валидность, ISO country metadata, Warsaw DST/бизнес-диапазоны, interval start<end/непересечение/уникальность дат, принадлежность FK, admission/operation ownership, freshness/idempotency и атомарность. Эти refinements обязательны по тексту/R-01–R-04, не заменяются зелёной структурной проверкой. Custom int64-decimal и стандартные date/date-time formats должны быть включены явно.

| ID | Сценарий | Требуемое поведение |
| --- | --- | --- |
| H-01 | Неизвестные/дубли JSON/query keys, coercion, большие body/массивы | Без внешнего вызова; фиксированные безопасные ошибки, без echo |
| H-02 | Все комбинации отсутствующих обязательных fields, затем полный запрос | Полный missing_fields, нет частичного state/claim; исправленный запрос может продолжить |
| H-03 | Повтор POST tenant / PUT с потерянным ответом | Один create по ключу; stale config version не применяет изменение второй раз |
| H-04 | Старый create key после expiry/стирания config | Нет создания новой мастерской/пилота по replay; технический tombstone без tenant-связи |
| H-05 | Чужие IDs/context/token scope, test headers в production | Отказ до Calendar/SMS; совпадение schema не даёт полномочий |
| H-06 | Перенос/отмена в любом режиме, при recovery другого разговора | Только Relay-запрос сотруднику, без Calendar lookup/OTP/подтверждения изменения |
| H-07 | Поддельный reason/NO_SLOTS, stale relay proof | Нет недоказанной классификации; только backend reason/свежий token либо RELAY_CONTEXT_REQUIRED |
| H-08 | После BOOKED/Relay отправлен новый контакт/intent/текст | OPERATION_REPLAY исходного результата; нет подтверждения/отправки новых аргументов |
| H-09 | UNKNOWN operation, другой slot/Relay, истёкший token/call | Нет второй операции/нового окна; PENDING либо безопасный replay/отказ |
| H-10 | Cursor подменён/другого tenant/истёк/совпал с удалённой строкой | Нет чужих/истёкших данных, ID-based keyset, никакого восстановления |
| H-11 | SMS не помещается / уведомление BOOKING отказало | Relay не отправлен, без молчаливой потери полей; BOOKING сохранён, статус SMS отдельно |
| H-12 | Admin/Tools/audit responses и errors | Только поля allowlist, null не становится нулём; нет PII/сырого payload/скрытых точных audit timestamps |

Это план application/transport-приёмки. Проверка документа и фикстур schema не является запуском Express/Zod, конкуренцией двух backend или живым подтверждением провайдеров; A-/V-сценарии остаются открытыми.

## 14. Документарная проверка R-05

28.11.2026 библиотека JSON Schema проверена установленным Python **jsonschema 4.10.3**, Draft202012Validator: **84 определения, 162 внутренних `$ref`, 18 уникальных method/path**. Все ссылки разрешаются локально, сетевые/внешние schemas не загружались. Проверены body/query и все объявленные success-проекции каждого маршрута, закрытые объекты и error DTO. Это не OpenAPI/генерация controllers и не доказательство совпадения будущей Zod-реализации со схемой.

Пройдены **274 schema-фикстуры** и **160 проверок ограниченных моделей**. В том числе: int64 без Number/coercion и overflow, offset/действительность даты, unknown keys/ограничения длин/размеров массивов, запрет добавления PII/provider payload в выходные проекции, null в аудите без четвёртого outcome, запрет DELIVERED/подтверждения Relay-визита, строгий replay envelope, nullable Relay token только для серверных mode/recovery-оснований. Отдельно исчерпывающе перебраны **126 непустых комбинаций** отсутствующих шести обязательных полей (63 Calendar + 63 Relay), с проверкой полного missing_fields и его DTO; это часть названных счётчиков, не дополнительные интеграционные тесты.

Модели проверяют приоритет reason для переноса/отмены/режима/recovery, различие UTF-16/code point SMS budgets, scoped HMAC cursor/expiry/domain, keyset после удаления пограничной строки, повтор create с изменённым body, потребление ключа при раннем стирании и запрет неизменного старого ключа после удаления ledger. Это упрощённые in-memory модели, не фактические SQL-транзакции/провайдерские доказательства и не весь криптографический/transport тестовый комплект.

В ходе проверки выяснилось: установленный FormatChecker не обеспечивал реальную date-time проверку без дополнительной настройки. Поэтому временный инструмент **явно включает** проверку Gregorian date/date-time через Python stdlib и custom int64-decimal; невозможная дата отклоняется. При реализации нельзя считать ключ `format` автоматически выполняемой проверкой или заменять semantic refinements только schema.validate.

Инструмент текущего ревью — `/tmp/opencode/gloso-http-review.py`, не комплект тестов репозитория. Фикстуры только искусственные, ключ cursor генерируется случайно в памяти; рабочая БД, реальные PII, SMS/Calendar/телефония не использовались, зависимости приложения не устанавливались. SQL крипто-аудита/служебного create ledger/ротация/праздники остаются R-06, затем требуется сквозное ревью R-01–R-06. Backend-код и новые коммиты не создавались.

Продолжение R-06: [аудит/служебный ledger/ротация](spec-audit-and-service-state.md) и [праздники](spec-polish-holidays.md) теперь конкретизированы. HTTP forms/route map не расширяются. Unknown holiday data → 503 DEPENDENCY_UNAVAILABLE без ложного NO_SLOTS/Relay proof; audit страницы authentic-decode разрешённой проекции, без ciphertext/key/служебных колонок. Исходный протокол проверки R-05 выше сохранён как история; итоговое сквозное ревью остаётся отдельной задачей.

Продолжение **29.11.2026**: [сквозной проход](../trackers/track-backend-cross-review.md) завершён, C-01 согласовал SQL/result_code и структурные условия Operation/OperationReplay/AvailabilityResult, C-05 отделил tenant readiness от process health. Формы существующих маршрутов не расширены; невозможные сочетания ответов теперь отклоняются схемой. Прежние 274/160 checks повторно проходят; дополнительные 652 schema cases и 109 SQL checks описаны в новом протоколе, не заменяют backend/API приёмку.
