# План реализации и критерии приёмки

Статус: **план v0.2 с частичным прогрессом локального каркаса**, не отчёт о готовом backend. Основание D-065: сначала документация, затем локальный backend, реальные интеграции и проверка до пилота. Актуальные дополнения — D-070–D-080; D-069 заменяет Zadarma/SMSAPI на Twilio. [Контракты R-01–R-06](track-backend-readiness.md) и [сквозное ревью 29.11.2026](track-backend-cross-review.md) завершены; toolchain каркаса проверен, общий этап 0 ещё открыт из-за live-проверок.

## Этапы

### 0. Завершить document-first проект

- [x] Ревью спецификаций и устранение найденных противоречий: [сквозной проход C-01–C-07](track-backend-cross-review.md), 29.11.2026. Новых продуктовых выборов для mock-ядра не потребовалось; будущая несовместимость реального провайдера требует отдельного решения.
  - [x] Выполнить документарное ревью и перечислить конкретные инженерные пробелы — [R-01–R-06](track-backend-readiness.md#2-оставшиеся-блокеры-полного-локального-ядра), 28.11.2026. Это не подтверждение закрытия всех замечаний.
- [ ] Проверка реальных публичных контрактов провайдеров и список обязательных экспериментальных проверок.
  - [x] Прочитать первичные публичные контракты Twilio/ElevenLabs/Google Calendar и зафиксировать источники/ограничения — [результаты](track-backend-readiness.md#3-что-установлено-по-публичным-контрактам), 28.11.2026.
  - [ ] Довести проверки до выбранного реального маршрута: metadata-only форма/корреляция, доступность номера и отправителя, инфраструктурная ретенция. Живые испытания остаются на этапах 3–4.
- [x] Зафиксировать версии runtime/зависимостей, границы модулей, поля таблиц, собственные API, условия восстановления и технические defaults; toolchain/manifest/lockfile проверены 29.11.2026, бизнес-протоколы ещё требуют реализации.
  - [x] Подготовить [базис локального ядра](../specifications/spec-local-core-contracts.md): версии, порты, порядок валидации, уточнения расписания и тестовые гарантии. Совместная установка/сборка проверены при реализации каркаса.
  - [x] Закрыть R-01–R-06 точными схемами/переходами/DTO и повторным ревью; не заменять эти контракты догадками при реализации. Это проектное закрытие, не готовая реализация.
    - [x] R-01/R-02: [состояния звонка/учёта/операции, SQL-ограничения, атомарные переходы и очистка](../specifications/spec-call-operation-state.md); SQL-фрагмент проверен в отдельном PostgreSQL 16.15, 30 проверок. Это не реализация и не интеграционная приёмка.
    - [x] R-03: [booking gate, единственный dispatch, доказательства и check/resolve DTO](../specifications/spec-booking-recovery.md); совместно 60 SQL-проверок, модель 61 состояния/144 переходов. Внешнего fencing/доказательства отрицательного Google-исхода по timeout нет; при неопределённости запрет сохраняется. Это не реализация и не приёмка.
    - [x] R-04: [конфигурация/UUID-якорь, version-CAS, каталог/расписание и оффбординг](../specifications/spec-tenant-lifecycle.md); совместная схема проверена в PostgreSQL 16.15 (32 новые проверки), 20 фикстур модели расписания. Это не backend-приёмка/гарантия физического удаления или live-переиспользования ресурсов.
    - [x] R-05: [полные HTTP DTO/семантика](../specifications/spec-http-api.md), [JSON Schema](../specifications/spec-http-dto.schema.json), 18 маршрутов; 274 schema-фикстуры и 160 проверок ограниченных моделей. Это не HTTP/backend-приёмка; storage create ledger и шифрование/служебные записи остаются R-06.
    - [x] R-06: [AES-GCM/AAD/ротация/поздние обновления, служебные admin/create/alert записи](../specifications/spec-audit-and-service-state.md), [польские праздники](../specifications/spec-polish-holidays.md); полная DDL в PostgreSQL 16.15, 41 SQL/41 crypto/83 holiday/19 model checks. Это не backend/живые гарантии физической ретенции, Telegram или disaster recovery.
    - [x] [Отдельное сквозное ревью R-01–R-06](track-backend-cross-review.md): 7 исправленных инженерных расхождений, 652 schema/109 SQL/19 IANA/30 bounded protocol checks, прежняя регрессия проходит. Подготовлен базис для локального каркаса, не production.
- [x] Зафиксировать явные блокеры production в [трекере](track-backend-validation.md); не подменять отсутствующие контракты фиктивными. V-проверки при этом остаются открытыми.

Локальный выход document-first завершён; каркас начат. До первой миграции зафиксированы manifest/types/lockfile и OCI digests, проверены Node 22 build/typecheck и PostgreSQL/Drizzle smoke tests на изолированной БД. Контейнеры не запускались. Реальный маршрут, аккаунты, физическая ретенция/restore и юридические условия — отдельный незакрытый барьер live-этапов 3–4.

### 1. Локальное ядро

- [ ] Структура модульного монолита; конфигурация, отдельные полномочия, Zod, безопасные ошибки/логи.
  - [x] Каркас [backend](../../backend/README.md): explicit mock/loopback env, запрет production, отдельная Admin-auth boundary, health no-store без conditional 304 и закрытые bootstrap logs. Восемь module boundaries обозначены; Tools binding, business DTO/parser/rate limits и use cases ещё не реализованы.
- [ ] PostgreSQL/Drizzle, явные миграции, тестовая БД и повторяемые фиктивные данные без реальных обращений.
  - [x] Test helper создаёт отдельный временный PostgreSQL cluster/database без TCP и рабочего DATABASE_URL; проверены pg/Drizzle commit/rollback и cleanup при ошибке теста.
  - [x] Drizzle schema/первая явная миграция R-01–R-06: 14 таблиц, проверка catalog parity со всеми нормативными SQL-блоками, data CHECK/FK/partial UNIQUE, apply/reapply, два CLI-процесса под lock, атомарный rollback и полная hash-history. Local-only runner требует отдельного подтверждённого URL, не импортируется HTTP startup. Всего 96 unit/HTTP и 18 integration tests на 29.11.2026; это не весь business A-/V-план.
  - [x] Реальные startup DB/schema/cleanup checks: ожидаемый catalog fingerprint из изолированных миграций (без runtime DDL), полный history и drift/trigger/RLS checks; tenant-lock/свежий DB time, expiry cleanup/detach, минимальные recovery/usage flags, due offboarding и UUID/tombstones. HTTP opt-in только через отдельные подтверждённые LOCAL_DATABASE_URL/LOCAL_CONFIRM_DATABASE; миграции не запускает. 105 unit/HTTP + 47 integration tests на 29.11.2026.
  - [x] Key configuration/AuditCodec и периодический expiry worker: bounded independent key snapshot, fixed 6-byte AES-GCM/AAD, committed reservations/cap/deployment registration, live-key authentication по страницам, shutdown/no-overlap/fail-closed maintenance. При явных локальных DB/ключах и успешных проверках process readiness=200; без ключей 503. 159 unit/HTTP + 57 integration tests. Это не атомарные call/usage/audit repositories и не business-приёмка; backup/restore/physical retention остаются V-блокерами.
- [ ] Admin API: настройки, каталог, расписание, свободная смена режима `CALENDAR ↔ RELAY` без сброса `RECOVERY_REQUIRED` (D-071), ручная активация, пауза/возобновление, технические статусы, чтение неистёкших операций/аудита и защищённая ручная сверка (`recovery/check`, `recovery/resolve` с проверкой `owner_version` и подтверждённого исхода).
  - [x] 30.11.2026: внутренние CreateTenant и ManagePilot/Pg repositories — strict partial settings, DB freshness/create ledger/tombstone, verifier port вне locks, atomic draft/UNIQUE loser rollback, D-076 Warsaw expiry, однократная активация и pause version-CAS/admin_actions. 231 unit/HTTP + 98 isolated integration tests, включая два процесса создания/активации и lost COMMIT. Нет HTTP/auth binding, полного TenantView/PATCH/services/schedule/status/offboarding use case и реального verifier; общий Admin API checkbox остаётся открыт.
  - [x] Продолжение 30.11.2026: opt-in Admin create/read/activate/pause, ReadTenant/Pg проекция, strict JSON/size/depth/Unicode/query/method/body-timeout/output guards и локальные Admin/unauth rate limits. 285 unit/HTTP + 103 isolated integration tests, реальный HTTP цикл с restart/replay и отказом при потере Admin DB pool. [Ручной curl/Postman тест](../specifications/spec-local-admin-testing.md) использует новый private cluster и synthetic fixtures; остальные Admin routes/AI admission/dispatch-capable mock providers остаются открыты.
  - [x] Configuration продолжение 30.11.2026: PATCH/settings, PUT/services и PUT/schedule — всего семь HTTP операций. MutateTenant/Pg adapter повторно проверяют version/lifecycle/gates после verifier, защищают Calendar/AI principals, не сбрасывают recovery при смене mode; stored-service cap/ownership/disable и canonical schedule атомарны с history/TenantView. 310 unit/HTTP + 119 isolated integration tests, включая два процесса, version/gate races и lost services COMMIT. Status/audits/recovery/offboarding entry point и AI/Calendar/Relay workflows ещё не реализованы.
  - [x] Чтение 30.11.2026: GET operations/audits, всего девять HTTP операций. Strict list query, scoped canonical HMAC cursor с отдельными ключами/TTL, UUID keyset и свежие expiry checks после locks; authenticated audit page без частичных ответов/crypto metadata, аудит доступен существующему UUID-якорю без config. 323 unit/HTTP + 126 isolated integration tests. Status требует tenant readiness/holiday coverage; он, recovery/offboarding и полные workflows остаются открытыми.
  - [x] Status 30.11.2026: GET `/admin/tenants/:id/status` — locked allowlisted snapshot, девять blockers в фиксированном порядке, `usage_unresolved` из постоянного флага или живого `ENDED/PENDING`, readiness/holiday coverage как tenant-specific 503 без скрытого десятого blocker/`allowed=true`, отсутствие provider refs/call ID/owner/lease в ответе. Recovery/offboarding entry point и полные workflows остаются открытыми.
- [ ] Домен времени/праздников/слотов и подписанная ссылка на слот; перерывы поддерживаются сразу, ограничение визита одним днём отделено от общего алгоритма интервалов для будущей поддержки перехода через полночь (D-077).
  - [x] Configuration слой R-04: strict сохранение семи дней, перерывов/исключений, объединение соседних интервалов, запрет overlap/дубликатов/overnight, конец 24:00. Это не UTC/DST алгоритм свободных слотов/праздников.
- [ ] Допуск/учёт и журнал внешних операций, audit allowlist/шифрование/ретенция; чистая точка расширения для будущих корректировок минут в `access` без возврата минут в первом релизе (D-075).
  - [x] Внутренний ApplyAiFacts и атомарные Pg call/usage/audit repositories: monotone coarse факты, однократное ceil-списание, свой gate, live authentication/revision-CAS/detach и recorded alert flags в одном commit. Проверены два worker-процесса под tenant lock, SQL/crypto rollback, bounded nonce retries и потерянный COMMIT response без повторного списания. 179 unit/HTTP + 79 isolated integration tests на 29.11.2026. Нет HTTP/provider binding/admission, полного operation workflow/Admin reader/Telegram; общий checkbox остаётся открыт.
  - [x] AI admission 30.11.2026: внутренний `AdmitCall` + `PgCallAdmissionRepository` — HMAC-SHA256 `idempotency` lookup по всем retained поколениям, durable `REJECTED`, `ADMISSION_REPLAY` без нового owner/окна, `ADMITTED/PENDING/OPEN` + gate `BUSY`, `start_owner_token`, 168h окно, `ai_deadline_at=first_seen+max_ai_seconds`, readiness/holiday fail-closed и offboarding/unknown без строки. Проверены replay/rotation/все blockers/expired-row race/два одновременных admission. 395 unit/HTTP + 147 isolated integration tests. Нет HTTP/provider binding, реального Twilio evidence, `CallContextResolver`, operation workflow BOOKING/RELAY_SMS и Admin/Telegram readers; общий checkbox остаётся открыт.
  - [x] Единственная первичная операция 30.11.2026: `ClaimOperation`/`AuthorizeOperation`/`FinalizeOperation` + `PgCallOperationRepository` — стабильный operation key HMAC закреплённым `idempotency` поколением, `ACTIVE/CONNECTED`+`CONFIGURED`, `PENDING/PREPARED`+owner, `OPEN → IN_PROGRESS`, booking gate `BUSY`/`external_ref`, единственный `PREPARED → AUTHORIZED` CAS с mode/config/gate checks, `COMPLETED → HANDLED`+audit `BOOKING_CREATED`/`RELAY_SENT`, `FAILED → OPEN` с освобождением gate, `UNCERTAIN → RECOVERY_REQUIRED`+один alert, replay/`PENDING_VERIFICATION`/`CALL_ALREADY_HANDLED`. 403 unit/HTTP + 164 isolated integration tests. Нет Calendar/SMS dispatch adapter, recovery check/resolve, HTTP Tools и реального provider evidence; общий checkbox остаётся открыт.
  - [x] Dispatch-слой 30.11.2026: чистые порты `CalendarPort`/`SmsPort`/`CallContextResolver`; `DispatchBooking`/`DispatchRelay` (claim→authorize→provider→finalize, всё вне SQL-tx, максимум один insert/одна отправка, UNKNOWN→UNCERTAIN, proven-no-effect→FAILED, in-memory SMS retry max 3 1s/3s только transient); conservative `HttpCalendarPort`/`HttpSmsPort` (5/5/10s, no redirects, no retry); внешний **external** stateful mock control plane (`mock:provider`, `/__mock__`, MOCK_TERMINAL, production отклоняется, survives backend restart); local-mock `LocalMockCallContextResolver`. 411 unit/HTTP + 173 isolated integration tests. Нет live Google/Twilio (V-02..V-06), recovery check/resolve, SMS_FAILURE, HTTP Tools, полный SMS renderer; общий checkbox остаётся открыт.
- [ ] Потерянное завершение звонка: сверка технического статуса, запрет второго AI до подтверждённого завершения, незавершённый учёт при неизвестной AI-длительности без оценочного/нулевого списания и безопасный сигнал администратору; технические ссылки не хранятся дольше разрешённого срока (D-079).
  - [x] Локальный L6 30.11.2026: в admission под tenant lock истёкший `ai_deadline_at` у `ADMITTED/ACTIVE` переводит сессию в `END_UNCONFIRMED`, сохраняет gate `BUSY` и usage `PENDING`, ставит `lifecycle_alert_recorded` и один `AI_RECOVERY_REQUIRED/AI_END_UNCONFIRMED` alert с expiry не больше сессии; `ENDED/PENDING` и `usage_recovery_required` дают `USAGE_UNRESOLVED` без оценочного/нулевого списания. 395 unit/HTTP + 147 isolated integration tests. Реальная metadata-only сверка Twilio AI-участка (V-02/V-03), provider refs, ручной resolve и периодический scan остаются открыты.

### 2. Mock-интеграции и отказоустойчивость

- [ ] Calendar/SMS/events adapters с явным тестовым режимом и управляемыми ошибками.
- [ ] Сценарии Calendar/Relay: недоступность Calendar на чтении (D-002), неизвестная услуга/комплекс (D-015/D-059), отсутствие слотов (D-054), `RECOVERY_REQUIRED` (D-064), просьба перенести/отменить визит через Relay без поиска в календаре и OTP (D-070); обязательные данные обращения и различие «любое время» от отсутствия ответа (D-016); единственный результат разговора, отдельный результат SMS.
- [ ] Межпроцессная сериализация, неизвестный исход и безопасная ручная сверка.
- [ ] Неполные Calendar/Relay-запросы: явный список всех недостающих обязательных полей без персональных значений; никаких внешних действий или сохранения частичной заявки; повтор полного запроса после уточнения допустим (D-078).
- [ ] Повторы SMS только в памяти, технические Telegram-сигналы без персонального содержимого.
- [ ] Тесты с реальным PostgreSQL, двумя процессами backend и внешним тестовым провайдером, переживающим рестарт backend.

### 3. Настоящие сервисы

- [ ] Реальный тестовый Calendar и Service Account; не использовать личные обращения в отладке.
- [ ] Реальные доверенные tools/binding ElevenLabs без аудио/транскрипций в backend; источник AI-времени — проверенный AI-участок Twilio, не conversation details/list ElevenLabs (D-080).
- [ ] Twilio Programmable Messaging: проверка отправки, ошибок и ограничений с выделенным тестовым получателем и польским отправителем.
- [ ] Twilio/ElevenLabs: допуск до AI, при занятом AI — сообщение телефонии без AI и без очереди (D-010), переадресация при неответе ~10 с, занятой линии и вне рабочих часов (D-052), резервные маршруты, привязки и максимальная длительность; проверить, что нативная интеграция не обходит backend.
- [ ] Telegram и мониторинг; ограниченные безопасные технические сообщения.

Доступные реальные сервисы можно испытывать раньше по мере готовности. Все боевые расходы и создание платных ресурсов требуют явного согласования.

### 4. До живого пилота

- [ ] Northflank + Neon в ЕЭЗ, миграции/секреты/health/readiness/фоновые задачи.
- [ ] Проверенное удаление и backup/restore, отсутствие утечек инфраструктурными логами; оффбординг за 14 дней: деактивация, затирание контакта сотрудника и отвязка номеров/агента/календаря, пустой UUID-якорь до естественного истечения аудита (D-072).
- [ ] Обновлённые на основе технических спецификаций регламент и политика приватности.
- [ ] Сквозная приёмка реальными тестовыми звонками, затем ручная активация 3–5 согласованных автосервисов.

## Матрица обязательных сценариев

| ID | Сценарий | Ожидаемый результат |
| --- | --- | --- |
| A-01 | Создание tenant/повтор конфигурации | Пилот не начинается сам, чужие привязки не перезаписываются |
| A-02 | Активация/повтор активации, окончание пилота на переходе DST | Один старт, 14 календарных дней Europe/Warsaw, без сброса расхода; несуществующее время окончания сдвигается вперёд на величину перехода, при повторяющемся выбирается более поздний момент, без отказа активации (D-076) |
| A-03 | Пауза/возобновление | Только новые AI-звонки; срок/минуты неизменны, оконченный пилот не оживает |
| A-04 | Последний доступный допуск, два процесса; второй звонок при занятом AI | Не более одного разговора tenant, без двойного решения/резерва; второму звонящему — сообщение телефонии без AI и без очереди (D-010) |
| A-05 | Два разных tenant | Независимость допусков, календарей, получателей и восстановления |
| A-06 | Конец срока/минут во время разговора | Текущий не обрывается по балансу, следующий старт запрещён |
| A-07 | Backend/БД не отвечает | Нет нового AI, резервный маршрут телефонии реально работает |
| A-08 | Максимум 180 секунд/потерянный end, сверка завершения и AI-длительности | Ограничение применено провайдером; локальный lease не выдаёт ложный конец. До подтверждения завершения нет второго AI; metadata-only сверка отделяет завершение от учёта. Неизвестная AI-длительность оставляет учёт незавершённым, без оценочного списания или подстановки нуля, с безопасным сигналом администратору; общая длительность Twilio не подменяет AI-длительность (D-079) |
| A-09 | 0/1/60/61 секунда AI-участка Twilio, время до AI и повтор события | 0/1/1/2 минуты, однократно; ожидание/сообщения телефонии до AI исключены: 60 секунд до AI + 61 секунда AI дают 2 минуты, 61 секунда до AI + 60 секунд AI — 1. Без AI нет списания; недоказанный AI-участок означает неизвестный расход, не 0. Прерванные разговоры и спам учитываются, возврат минут не реализован (D-060/D-075/D-080) |
| A-10 | Поздний/replay/старый call event | Не создаёт новый расход после удаления ключей; требует безопасного разбора |
| A-11 | Праздник/явное открытие/перерыв, граница суток | Приоритеты расписания, полный визит не пересекает запрет; несколько рабочих интервалов в день поддерживаются; конец ровно в `24:00` допустим, интервалы/визиты через полночь отклоняются (D-077) |
| A-12 | Минимум 60 минут, горизонт, шаг, буфер | Все условия одновременно и перепроверяются перед созданием; горизонт до конца местного дня `today + horizon_days`, сетка от `00:00`, длительность услуги не округляется. Буфер только между визитами, без обрезки рабочего дня; занятость читается и за границами поиска на величину буфера (D-074) |
| A-13 | DST, прошлое/несуществующее/двусмысленное время | Нет случайного или неоднозначного визита |
| A-14 | Неизвестная или настроенная услуга/комплекс, нет слотов, ошибка чтения Calendar | Relay разрешён с предупреждением, что визит не подтверждён; настроенный комплекс со своей длительностью принимается, длительности услуг не суммируются (D-002/D-054/D-059) |
| A-15 | Успешная запись/повтор tool call | Один Google event, один логический SMS, прежний результат |
| A-16 | Конфликт до создания, затем другой слот | Нет первой записи, допустима одна успешная новая попытка |
| A-17 | Падение до/после Google insert и до commit | Неизвестный исход сверяется по прежнему ID в исходном календаре, дубля нет. Внешний mock переживает рестарт backend и отдельно управляет принятием запроса, завершением insert и потерей ответа; считает внешние insert-вызовы, не скрывает повторы автоматической дедупликацией |
| A-18 | `404` при ещё выполняющемся insert, `409`, `5xx` | Gate не освобождается по ложному доказательству отсутствия |
| A-19 | Истёкший lease/старый владелец/новый процесс | Нет нового бронирования поверх неизвестного внешнего действия |
| A-20 | Calendar на сверке, новый звонок или просьба перенести/отменить | Новая Relay-заявка допустима, исходная неизвестная не дублируется; перенос/отмена передаются без поиска в календаре и OTP (D-070); смена режима не сбрасывает `RECOVERY_REQUIRED` (D-071) |
| A-21 | Создание успешно, SMS отказал | Визит сохранён, аудит «запись создана», отдельный сигнал администратору |
| A-22 | Временный/постоянный/неизвестный SMS-исход | Только допустимые повторы в памяти, без слепого повтора неизвестного |
| A-23 | Рестарт во время Relay/SMS | Нет восстановления текста из БД, нет ложной гарантии доставки |
| A-24 | Другой контакт/скрытый Caller ID, обязательные данные | Явный контакт в любом валидном E.164 (локальный 9-значный → +48) принят без OTP; нет полномочий на старые визиты; обязательные поля проверяются, «любое время» не равно отсутствию ответа. Для каждого отсутствующего/пустого обязательного поля и их сочетаний Calendar/Relay возвращают `INCOMPLETE_REQUEST` со всеми недостающими полями без персональных значений; нет внешних вызовов/намерения операции/захвата gate/сохранения частичной заявки, полный повтор после уточнения разрешён. При завершении без операции аудит без результата, минуты учитываются (D-016/D-019/D-078) |
| A-25 | Подмена tenant/call/service/slot/подписи | Отказ до внешнего действия, чужие данные не раскрываются |
| A-26 | Истёкший токен завершённой/новой операции | Только безопасный повтор старого результата, не новое создание |
| A-27 | Без операции/неизвестный исход | Результат аудита отсутствует, не четвёртый статус и не ложная ошибка |
| A-28 | Аудит: время, длительность, сохранение | Часовой интервал по времени завершения разговора (при потере — от часа начала AI), целые списанные минуты, ни секунды/PII/скрытой точной метки (D-073) |
| A-29 | Срок 7 дней, неизвестная операция | Ссылки удалены, минимальный запрет остаётся до безопасной проверки |
| A-30 | Срок аудита/простой/backup restore, оффбординг | Нет чтения истёкшего, нет возвращения после восстановления; физическая политика проверена; за 14 дней контакт и привязки затёрты, пустой UUID-якорь остаётся до истечения аудита (D-072) |
| A-31 | Telegram/логи/ошибки SDK | Нет текста/контактов/секретов, один логический сигнал на переход |
| A-32 | Live с тестовыми headers/adapters | Отказ запуска/конфигурации, не фиктивный production-успех |
| A-33 | Визит после конца пилота | Во время активного пилота создание разрешено в пределах горизонта; окончание пилота событие не отменяет |
| A-34 | Twilio → ElevenLabs и допуск | Проверка допуска выполняется до старта AI; нативная интеграция, обходящая backend, не включается; переадресация при неответе ~10 с/занятой линии и вне часов работает (D-052) |
| A-35 | Twilio: номер, отправитель, регион | Польский номер и отправитель SMS подтверждены; регион/DPA отражены в политике; нет ложного production-успеха |

Матрица задаёт план тестов, а не заявляет, что эти сценарии уже проверены. Для сетевых гарантий недостаточно unit-тестов mock-адаптера: нужны реальные контрактные/сквозные проверки.
