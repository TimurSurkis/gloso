# Инженерный базис локального ядра

Дата: 28 ноября 2026 г. Обновлено после сквозного ревью 29.11.2026. Статус: **проект инженерных контрактов v0.2**, подготовленный по результатам [ревью готовности](../trackers/track-backend-readiness.md). Не меняет продуктовые решения и не закрывает весь этап 0. Для R-01/R-02 подготовлен [контракт состояний и SQL-ограничений](spec-call-operation-state.md), для R-03 — [gate/сверка/DTO](spec-booking-recovery.md), для R-04 — [конфигурация/lifecycle](spec-tenant-lifecycle.md), для R-05 — [HTTP/DTO](spec-http-api.md), для R-06 — [аудит/служебное состояние](spec-audit-and-service-state.md) и [праздники](spec-polish-holidays.md); SQL/схемы проверяются отдельно. [Сквозное ревью](../trackers/track-backend-cross-review.md) завершено, базис для локального каркаса подготовлен; это не live-готовность. Этот документ не разрешает придумывать недостающие протоколы непосредственно в коде.

## 1. Runtime и зависимости

Целевой runtime остаётся Node.js 22 LTS согласно AGENTS.md. По [официальному индексу релизов](https://nodejs.org/dist/index.json) на дату ревью предложен **22.23.5**, npm **10.9.9**. TypeScript — `strict`, ESM. PostgreSQL — **16.15**: SQL-фрагмент R-01/R-02 проверен во временном локальном экземпляре этой версии. 29.11.2026 runtime установлен отдельно от системного Node 24 с проверкой официального SHA-256; Node/PostgreSQL OCI index digests зафиксированы в [toolchain.lock.json](../../backend/toolchain.lock.json). Проверены registry metadata, не запуск контейнеров.

Проверены метаданные npm, но не совместная установка/сборка. Предлагаемые прямые зависимости фиксируются точно, без `^`/`~`; транзитивные — `package-lock.json`, воспроизведение через `npm ci`.

| Пакет | Предлагаемая версия | Назначение |
| --- | --- | --- |
| `typescript` | `6.0.3` | Компилятор; версия опубликована, не требуется переход на latest major 7 |
| `express` | `5.3.0` | HTTP transport |
| `drizzle-orm` | `0.45.4` | PostgreSQL repositories |
| `drizzle-kit` | `0.31.11` | Явные миграции |
| `zod` | `4.6.7` | Строгие DTO/конфигурация |
| `pg` | `8.23.1` | Драйвер PostgreSQL |
| `luxon` | `3.7.2` | IANA/DST-календарная арифметика |
| `libphonenumber-js` | `1.13.17` | Проверка/нормализация контакта, полные metadata |
| `vitest` | `5.1.2` | Тесты; Node 22.23.5 удовлетворяет объявленному `^22.12.0` |
| `tsx` | `4.23.15` | Локальный запуск TypeScript |
| `@types/node` | `22.20.7` | Типы именно Node 22, не latest 26 |

Источники: `https://registry.npmjs.org/<package>/<version>` (для scoped-пакетов URL-encoding). В первоначальном документарном ревью runtime/npm-пакеты не устанавливались. Продолжение 29.11.2026: [manifest](../../backend/package.json)/lockfile фиксируют все прямые зависимости и типы Express **5.0.6**, pg **8.23.1**, Luxon **3.7.6**; совместная установка/сборка и committed тесты выполнены, не только metadata/engines проверка.

Сборка, typecheck, unit-тесты и проверка зависимостей обязательны после установки. Совместимость `engines` не является security-аудитом. Обновления patch-версий выполняются с повторными тестами; этот список не означает бессрочную фиксацию уязвимой версии.

Проверенный каркас: `npm ci --ignore-scripts`, `typecheck`, `build`, **65 unit/HTTP/architecture/toolchain tests + 2 isolated PostgreSQL/Drizzle tests**, полный `npm audit` и `--omit=dev` без известных vulnerabilities на 29.11.2026. `skipLibCheck=true` ограничен чужими declarations Drizzle; strict/exactOptionalPropertyTypes для нашего кода сохранены. Узкий override esbuild **0.25.12** в deprecated `@esbuild-kit/core-utils` закрывает обнаруженную dev-цепочку GHSA-67mh-4wv8-2f99, совместимость CLI/transforms проверена; downgrade/audit fix --force не применялись. Подробности/границы — [backend README](../../backend/README.md). Это не весь A-/V-план и не работающие business use cases.

Продолжение миграций 29.11.2026: Drizzle schema **14 таблиц/144 колонки**, SQL/snapshot/journal и explicit local-only `db:migrate` добавлены. Defaults SQL `0` обходят невозможность Kit сериализовать bigint literal, без смены TS bigint-типа. Catalog parity с нормативными DDL, реальные ограничения данных, apply/reapply, два CLI-процесса под advisory lock, rollback и вся hash-history проверены; повторная offline генерация изменений не даёт. Итого **96 unit/HTTP + 18 integration tests**. Runner не импортируется HTTP startup; это не готовые runtime schema/key/retention checks, readiness всё ещё false. Не запускать raw snippets вместо явных миграций; production/remote миграции пока запрещены local config.

Следующее продолжение: реальные startup DB/schema/expiry-cleanup checks реализованы и подключены opt-in через LOCAL_DATABASE_URL/LOCAL_CONFIRM_DATABASE (строго local-only, без fallback к DATABASE_URL/migration URL). Expected catalog fingerprint создаётся командой `db:fingerprint` только на новом временном PostgreSQL 16; runtime проверяет его read-only и не применяет SQL. DB preparation отделена от READY: обязательный финальный callback key/config verification ещё не реализован в composition, не заменён dummy success. Tenant cleanup использует R-06 locks/свежее время БД, сохраняет unknown recovery/usage, удаляет expired audit без decrypt и выполняет due offboarding. **105 unit/HTTP + 47 integration tests**; периодический worker/codec/physical retention/backup-restore не объявляются выполненными.

Продолжение crypto 29.11.2026: key snapshot/AuditCodec/committed budget/deployment
registration и startup key verification реализованы; periodic expiry cleanup
работает без overlap после DB preparation, в том числе без ключей.
**159 unit/HTTP + 57 integration tests**. При явных локальных DB/ключах, registered writer budget
и успешной authentication живого аудита process readiness открывается; это не
реализация business endpoints/AI admission/pilot. Атомарные audit/call/usage
repositories, persisted rotation/CAS и реальные provider contracts ещё не готовы.

Продолжение 30.11.2026: внутренний atomic lifecycle/usage/audit проверен; добавлены
CreateTenant с strict settings parser/create-key ledger и ManagePilot с первой
активацией/идемпотентным повтором/паузой. ResourceAssignmentVerifier — только порт,
runtime-реализации нет; verification/credentials HTTP не выполняются под locks.
Свежесть create key проверяет DB time; replay/unique loser не применяют новый body,
не продлевают окно и не создают конфигурацию к прежнему пустому якорю. PilotCalendar
реализован локально на Luxon: D-076 с явным выбором позднего repeated instant.
Общий Pool transaction helper владеет checkout до BEGIN и не retry неизвестный
COMMIT. Это ещё не Admin HTTP/TenantView/Config PATCH, полный R-04/R-05, admission
или реальный AI-пилот; подробные результаты/границы — [backend README](../../backend/README.md).

## 2. Composition и границы модулей

Configuration продолжение 30.11.2026: добавлены MutateTenant/Pg repository и
PATCH/services/schedule HTTP. Body/schema нормализуются до SQL; PATCH preflight
заканчивает короткую транзакцию до verifier, commit повторно проверяет version/
lifecycle/resource gates и точное совпадение проверенного кандидата. Profile ref
рассматривается как principal identity; rotation того же профиля не является
сменой ресурса. Минимальный recovery/истечение lease/TTL не разрешает подмену.
Смена mode/прочих нересурсных параметров не сбрасывает gates/usage/операции.

Каталог заменяется атомарно: неизвестный/чужой ID не становится новой записью,
omitted IDs отключаются, cap 200 проверяется на все stored rows, в том числе
disabled. Расписание строго versioned/семь дней, exception даты реальны/уникальны;
daily intervals сортируются и объединяются только без разрыва, overnight не
добавляется. Updated config/version/admin action/TenantView projection имеют один
commit, no-op не пишет history, unknown COMMIT не replay вслепую. Никаких новых
provider endpoints/очередей/платных функций эти операции не добавляют.

Дальнейшее продолжение 30.11.2026: create/read/activate/pause подключены к четырём
защищённым local Admin routes. Явный `LOCAL_ADMIN_API=enabled` требует LOCAL DB/
keys и readiness; без него health-only поведение сохранено. Строгий bounded
`LOCAL_ADMIN_FIXTURES_JSON` содержит server profile allowlist и verdicts только
synthetic ресурсов, не live credentials. Необъявленное получает UNKNOWN; реального
assignment/reuse proof нет. В composition нет provider dispatch, статический
verifier должен быть заменён stateful mock перед его появлением. [Инструкция
ручного теста](spec-local-admin-testing.md) задаёт private PostgreSQL и curl/Postman.

Transport: общий Bearer boundary, единый Admin/verified-IP limiter с bounded TTL
map, strict UTF-8 JSON scanner (decoded duplicate keys/depth/scalars/root), route
body budgets и output schemas. Неожиданные GET body/query, compression/MIME,
unsupported methods/implicit HEAD не допускаются. DB read возвращает только
проверенную TenantView после locks и до erasure, без raw ORM/crypto/call linkage.
Это не остальные Admin/Tools routes, AI admission, полный R-04/R-05 или пилот.

### Локальная конфигурация ключей R-06

Инженерная привязка для текущей реализации, без новых продуктовых функций:
`LOCAL_KEYRING_JSON` — secret env JSON с ровно пятью полями `audit`, `idempotency`,
`slot`, `relay`, `cursor`. Каждое — `{write_key_id,keys:[{id,secret_hex}]}`: 1–8
поколений, profile ID по R-06, секрет — 32 bytes lowercase hex, writer обязан быть
в наборе. Общий JSON ≤16 KiB, объекты strict; повтор ID/material и совпадение
material между семействами либо с Admin tokens запрещены. Примеры с настоящими
секретами не сохраняются. Формат не доказывает CSPRNG-происхождение/историю ключа;
генерация, неизменность kid/material и rollout/сроки старых verification keys —
обязанность deployment. Mock/provider credentials остаются отдельными.

Snapshot загружается до SQL, хранит opaque KeyObjects без публичного JSON-секрета.
AuditCodec принимает только фиксированную проекцию R-06/свежее DB-время, проверяет
expiry до crypto и не выполняет SQL/secret-store network. Для encrypt требуется
синхронный permit исходного write kid; permit выдаётся лишь после committed
atomic reservation отдельным Pool, максимум 256 за раз, без tenant locks и без
возврата неиспользованных reservations. Приложение не делает upsert бюджета.
Отдельная local-only deployment-команда `audit:key-register --key-id <id>`
идемпотентно регистрирует только несекретный configured audit kid; существующий
счётчик не сбрасывает/не уменьшает. Цель — подтверждённый LOCAL_DATABASE_URL,
не рабочий DATABASE_URL и не миграция при старте.

Startup после schema/expiry cleanup проверяет регистрацию/доступность audit
writer budget, наличие нужных сохранённым живым строкам поколений и authentication
живого аудита ограниченными страницами, без отдачи plaintext/SQL ошибок. Старые
slot/relay/cursor generations нельзя безопасно удалять по отсутствию SQL-ссылок:
их rollout/сроки из R-06 сохраняются. Наличие codec не означает реализованных
атомарных call/usage/audit repositories, HTTP audit page или production readiness.

- Восьми модулям из архитектурной спецификации соответствуют отдельные `domain`/`application` части; composition root подключает HTTP, repositories и adapters.
- Общие технические типы (`Instant`, `Clock`, безопасный код ошибки) не импортируют бизнес-модули. Межмодульные сценарии координируются application-слоем, не взаимными импортами domain.
- Транзакционный координатор получает одно соединение `pg`, вызывает repositories и завершает commit/rollback до любого внешнего HTTP. Используется только transaction-level advisory lock, не session lock на pooled connection.
- Все изменения допуска, расхода и логической операции разговора используют [фиксированный порядок locks R-01/R-02](spec-call-operation-state.md#4-порядок-транзакций-и-допуск), не произвольные вызовы repositories из controllers.
- Конструкторы принимают порты и `Clock`. Доменные функции не читают `process.env` и не знают Express/Drizzle/SDK.

## 3. Контракты внешних портов

Локальная привязка lifecycle-транзакции (продолжение R-01/R-06): внутренний
`ApplyAiFacts` принимает **отдельную доверенную identity** и strict technical
evidence `CONNECTED(startedAt)`, `END_UNCONFIRMED` после metadata-only сверки либо
`ENDED(presence,startedAt?,endedAt?,aiSeconds?)`. Для CONNECTED presence начало
обязательно, UNKNOWN/NOT_CONNECTED не принимают произвольные секунды. Это не
новый Provider/Tools endpoint и не разрешение доверять JSON модели/подписи без
проверки AI-участка. Числа AI-seconds и точные границы остаются только в памяти;
достоверность/согласованность/финальность даёт будущий adapter V-02/V-03. Разница
границ не подставляется вместо неизвестной длительности.

Координатор получает уже committed EncryptionPermit (достаточный для максимум
трёх локальных crypto attempts), до tenant locks; после всех R-06 locks использует
свежее DB time. Missing/expired/erased/rejected session не upsert/не активируется.
Финал обновляет SETTLED/агрегат/свой call gate/живой audit/revision-CAS и нужные
recorded flags/technical alerts **одним commit**, без Calendar/SMS/Telegram HTTP.
Конфликт сравнимой coarse projection не корректирует баланс/часы, а записывает
один безопасный usage signal в исходном окне. Реальный replay не encrypt заново.
Unknown конец держит вместимость; known end/unknown seconds освобождает только
свой gate, но оставляет ENDED/PENDING и запрет нового допуска R-01.

Expired audit требует detach до DELETE без decrypt, DETACHED не возвращается к
LINKED, новая строка разрешена только при первом CONNECTED/NONE и живом expiry.
Исчезнувший LINKED audit — ошибка, не upsert. Nonce UNIQUE collision откатывает
всю транзакцию и повторяет только локальную фиксацию, максимум 3 attempts с
новым nonce/без refund; другие SQL/commit ошибки не повторяются вслепую. Gate
Calendar/операции, конфигурация, paused/пилотные даты и source TTL не сбрасываются.
Два worker-процесса должны подтвердить однократное списание; это ещё не admission,
верификация webhook, полный booking/Relay workflow или A-/V-приёмка.

Все результаты ниже — tagged unions с фиксированными кодами, не provider payload. Ошибка разбора, обрыв соединения или необъяснимый ответ после возможного внешнего изменения консервативно означает неизвестный исход.

| Порт/операция | Вход | Разрешённый результат |
| --- | --- | --- |
| `CallContextResolver.resolve` | Данные аутентифицированного transport, не JSON модели | Проверенные `tenant_id`, внутренний `call_id`, binding; либо отказ |
| `ProviderEventVerifier.verify` | URL/headers/body только в памяти | Проверенные технические поля и тип события; либо безопасный отказ. Не отдаёт body домену |
| `CallLifecyclePort.inspect` | Разрешённые краткоживущие ссылки Twilio и проверенная привязка AI-участка из БД | Состояние AI `ACTIVE / ENDED / UNKNOWN`; отдельно AI-длительность `KNOWN / UNKNOWN`, проверенный конец если доступен. Только участок с подключённым AI, без ожидания/сообщений телефонии; полная длительность входящего звонка не подставляется. Не возвращает аудио, transcript, summary или телефон |
| `CalendarPort.readBusy` | Исходный ресурс календаря, UTC-диапазон | `AVAILABLE` со списком `[start,end)` либо `UNAVAILABLE`. Вложенная ошибка календаря не равна пустому busy |
| `CalendarPort.createEvent` | Исходный calendar/profile, стабильный event ID, маркер операции, проверенное обращение и время только из памяти | `CREATED`, `REJECTED_NO_CREATE` с доказанным отказом, `UNKNOWN`. Не выдаёт `SLOT_CONFLICT` по HTTP 409 |
| `CalendarPort.inspectEvent` | Только исходные calendar/profile/event ID и ожидаемый маркер | `MATCHED`, `NOT_FOUND`, `MISMATCH`, `UNAVAILABLE`. `NOT_FOUND` не доказывает `CONFIRMED_NOT_CREATED` |
| `SmsPort.send` | Зафиксированный получатель сотрудника, sender profile, текст только в памяти | `ACCEPTED` (с краткоживущим message reference, если нужен), `REJECTED_TRANSIENT_NO_ACCEPT`, `REJECTED_PERMANENT_NO_ACCEPT`, `UNKNOWN` |
| `TechnicalAlertPort.send` | Фиксированная категория, tenant UUID, безопасный код ошибки, `requires_review` | `ACCEPTED`, `REJECTED`, `UNKNOWN`; не обещает exactly-once доставку |
| `HolidayCalendar` | Польская местная дата | KNOWN {is_holiday,dataset_version} либо UNKNOWN/HOLIDAY_DATA_UNAVAILABLE; версия/диапазон по [R-06](spec-polish-holidays.md). Неизвестный необходимый год — технический отказ, не NO_SLOTS/Relay |
| `ResourceAssignmentVerifier.verify` | Тип ресурса, канонический ID и server profile из конфигурационного запроса, не данные звонящего | `VERIFIED_FOR_ASSIGNMENT` с проверенной идентичностью либо `UNKNOWN / UNAVAILABLE`. Ни SQL uniqueness, ни отсутствие прежней конфигурации не доказывают безопасное переиспользование; условия/границы live-контракта — [R-04](spec-tenant-lifecycle.md#7-отвязка-не-равна-безопасному-переиспользованию) |

`CallLifecyclePort` выделен для D-079/D-080: подпись входящего webhook и активный запрос состояния Twilio — разные задачи. Наличие внутреннего интерфейса не доказывает, что реальный адаптер уже существует. Его metadata-only реализация и соответствие Twilio-участка фактическому AI-времени блокируются V-02/V-03. Данные времени доставляются до application-слоя без сырых callback bodies; точные секунды используются для расчёта, но не сохраняются в аудите. Вызовы ElevenLabs conversation details/list не используются для учёта времени.

Нормализованный lifecycle-result дополнительно различает ai_presence UNKNOWN/CONNECTED/NOT_CONNECTED, verified start/end hour при их наличии и финальность KNOWN AI-seconds. ACTIVE не допускает финального settlement; ENDED может иметь UNKNOWN duration. KNOWN означает не промежуточную метрику, а проверенное окончательное значение именно AI-участка. Start/end timestamps обрабатываются только в памяти до округления; если end hour отсутствует, он не восстанавливается из receipt-time/округлённого start. Точные seconds/их hash не сохраняются ради сравнения повторов — сравнивается только разрешённая проекция R-01. Mock обязан воспроизвести эти независимые признаки; реальный adapter не объявляется реализованным наличием типа.

`CalendarPort` не обещает атомарного «создать, если свободно»: проверка busy выполняется приложением перед insert, а Google не блокирует параллельные ручные записи. Автоповторы изменяющих вызовов внутри HTTP-клиента/SDK выключаются либо явно обосновываются контрактом; timeout не превращается в `REJECTED_NO_CREATE`.

Для BOOKING действует более узкий [R-03](spec-booking-recovery.md#9-единственный-dispatch-и-переходы): максимум один изменяющий HTTP-вызов, без повторов после redirect/refresh-auth/timeout; смена владельца не передаёт право dispatch. `inspectEvent.MATCHED` требует исходные calendar/profile/ID, точный технический маркер и confirmed-статус, полученные partial response без содержимого визита. Отрицательный GET не доказывает терминальное отсутствие эффекта. Модель mock может отдельно дать `MOCK_TERMINAL` через доверенный test control plane; у live Google такая возможность не предполагается.

## 4. DTO, безопасные ошибки и порядок валидации

Для новых `/tools/bookings` и `/tools/relay`:

1. Ограничить размер запроса и проверить синтаксис JSON; не логировать тело или ошибку парсера с фрагментом тела.
2. Проверить transport authentication и доверенное session binding.
3. Найти все недостающие обязательные поля по D-078. Затем проверить строгие типы, неизвестные ключи и форматы. В ответе — только allowlist путей/кодов без значений и Zod message с пользовательским текстом.
4. Проверить принадлежность услуги/слота tenant и жизненный цикл сессии. Неполный запрос не вызывает Calendar/SMS и не создаёт намерение операции.
5. Атомарно проверить единственную логическую операцию и идемпотентность; после commit выполнять внешнее действие.

Тела bookings/relay содержат общие поля обращения **на верхнем уровне**, как в примере раздела 3 HTTP-спецификации, плюс `slot_id` либо `preferred_time`. Отдельная неописанная обёртка `request` не подразумевается. `preferred_time.REQUEST.text` тоже обязательно непустое; его отсутствие возвращается как `preferred_time.text`. Неполный `vehicle` перечисляет недостающие вложенные поля.

При одновременно недостающих и неверно заполненных полях сначала возвращается `INCOMPLETE_REQUEST` со всеми недостающими полями; после их заполнения — `INVALID_REQUEST` с `invalid_fields: [{field, code}]`. Неизвестные ключи дают только `{field:"$",code:"UNKNOWN_FIELDS"}` без отражения произвольного имени ключа. Ошибка типа всего объекта даёт `INVALID_REQUEST`; не следует имитировать полученные персональные данные. Точный список безопасных путей/кодов — [R-05](spec-http-dto.schema.json).

Дополнительные коды валидации — `INVALID_TYPE`, `INVALID_FORMAT`, `TOO_LONG`, `OUT_OF_RANGE`; значения не включаются. Для нового действия с завершённой сессией — отказ, не повтор нового внешнего действия. Повтор уже завершённой операции может вернуть только технический результат после проверки подписи и контекста; нельзя подтверждать новое время из изменённых аргументов старым результатом.

Ограничения конфигурационных полей/каталога, JSONB расписания и version-CAS зафиксированы в [R-04](spec-tenant-lifecycle.md); обращения, HTTP-размеры, все Admin/Tools DTO, stateless Relay-основание, scoped pagination и OPERATION_REPLAY — в [R-05](spec-http-api.md) с [машинной схемой](spec-http-dto.schema.json). Структурная schema validation не заменяет форматы/refinements/полномочия и application-транзакции.

## 5. Точность расписания

Следующие уточнения конкретизируют D-044–D-050, D-074, D-077 без изменения defaults:

- Сравнение полуоткрытых интервалов: `[s,e)` конфликтует с `[bs,be)`, когда `s < be && e > bs`.
- Для буфера `b` кандидат конфликтует с `[bs-b,be+b)`. Буфер не прибавляется к длительности услуги и не вычитается из рабочего времени. Занятость для расчёта читается за диапазон поиска, расширенный на `b` с обеих сторон: соседний визит вне диапазона тоже может запрещать слот.
- Нижняя граница `start >= now + minimum_lead`; верхняя — начало следующих суток после `today + horizon_days`. Сам визит должен целиком поместиться до этой границы и в один рабочий интервал.
- Граница суток строится календарной арифметикой `Europe/Warsaw`, не прибавлением 24 часов UTC. `24:00` конца интервала нормализуется в начало следующих местных суток.
- Полная длительность услуги — прошедшие минуты между конкретными UTC-моментами, без округления к шагу сетки. Сетка строится по местным часам от `00:00`.
- Несуществующий локальный кандидат слота не генерируется. Для повторяющегося часа два конкретных момента различаются UTC-смещением; запрос без однозначного момента не принимается. Алгоритм разрешения конца пилота из D-076 не применяется к визитам.
- Рабочие интервалы преобразуются в непрерывные UTC-компоненты по множеству допустимых местных показаний часов, не через произвольный fold/shift endpoints. Полный контракт и DST-примеры — [расписание](spec-scheduling-and-booking.md#рабочие-интервалы-на-переводе-часов).
- При окончательном создании перепроверяются lead/horizon, конфигурация, услуга, полная длительность и busy; TTL slot token не отменяет эти проверки.

Праздники рассчитываются через порт с версией данных; источник, правила/окно и фикстуры — [R-06](spec-polish-holidays.md). DST-реализация будущей библиотеки/scheduler ещё требует application-тестов. Расширение через полночь отделяется архитектурно, но не реализуется.

## 6. Аудит и поздние события

- Часовой интервал и `expires_at` не содержат скрытой точной метки: `bucket = floorToUtcHour(verified_ai_end)`, `expires_at = bucket + 30×24h` (D-073).
- До проверенного end временно используется час подтверждённого начала AI, не время доставки первого webhook. Поздно доставленное событие обязано нести проверенный исходный момент.
- `charged_minutes = null` обозначает неизвестный расход; `0` допустим только при подтверждённых нулевых AI-секундах. `outcome = null` не означает разрешения повторить неизвестную внешнюю операцию.
- Поздний подтверждённый end может исправить временный bucket по D-073 только пока разрешена техническая связь и строка аудита ещё не истекла. Удалённая/истёкшая строка не воссоздаётся, поздний исход бронирования сам по себе не меняет срок хранения.
- Любое чтение и обновление проверяет срок по свежему DB time после locks. Полная схема nonce/tag/AAD/key ID, ротация и атомарное обновление usage/audit — [R-06](spec-audit-and-service-state.md); NONE/LINKED/DETACHED явно отличают первую вставку от запрещённого воскрешения. Не добавлять произвольные encrypted JSON миграцией.

## 7. Тестовый режим и проверяемые гарантии

- Первый локальный профиль: только mock Calendar/SMS/call lifecycle/alerts и отдельный тестовый resolver. Никаких ключей живых провайдеров и расходов.
- При `NODE_ENV=production` mock/test transport запрещены; до проверки реальных адаптеров production-запуск отклоняется. Любая будущая комбинация mock/live задаётся явно, не выводится из наличия env-переменной.
- Тестовые ссылки на звонки случайны и фиктивны; реальные контакты/звонки не копируются в fixtures. Процесс тестов получает только URL специально созданной временной БД; рабочего `DATABASE_URL` недостаточно для разрешения очистки.
- Тесты конкурентности — реальный PostgreSQL, два отдельных процесса backend, отдельный mock-провайдер. В нём управляются принятие запроса, задержка завершения, потеря ответа и рестарт backend; его состояние не теряется при рестарте backend.
- Mock обязан воспроизводить и слабые гарантии: event отсутствует при ещё выполняющемся insert; неизвестный SMS; отдельные подтверждения конца и длительности; старый worker возобновляется после смены владельца. Нельзя проверять надёжность только мгновенным идемпотентным mock.
- Фикстуры D-076: активация `2027-03-14T02:30:00+01:00` → окончание `2027-03-28T03:30:00+02:00`; активация `2027-10-17T02:30:00+02:00` → `2027-10-31T02:30:00+01:00`. Это фиктивные времена пилота, не сохраняемые данные визита.
- Readiness до соединения/очистки — false; миграции только явно. Проверять не только HTTP-ответ, но и число внешних вызовов, разрешённые поля БД и отсутствие PII в захваченных тестовых логах.

### Управляемый mock Calendar

Mock Calendar — отдельный тестовый HTTP-провайдер с управляемыми фазами `REQUEST_RECEIVED → INSERT_FINISHED → RESPONSE_SENT`. Остановка backend не останавливает принятый mock-провайдером запрос и не очищает его состояние. Сценарии управляются тестовым барьером, а не случайным `sleep`.

| Сценарий mock | Наблюдаемое поведение | Требование к backend |
| --- | --- | --- |
| Запрос ещё выполняется | `inspectEvent` возвращает `NOT_FOUND`/404, после снятия барьера событие появляется | Не освобождать gate и не запускать новый insert по одному отсутствию события |
| Событие создано, ответ потерян | Event остаётся у mock, backend видит timeout либо обрыв соединения | Сверить тот же ID в том же календаре, не создавать новый event или дублирующий Relay |
| Ответ 409 duplicate | Event с ID уже существует; отдельно моделируются совпадающий и чужой маркер операции | Не трактовать 409 как конфликт слота или автоматический успех; сверять принадлежность |
| Ответ 5xx | Раздельные сценарии: событие создалось и событие не создалось | В обоих случаях без достаточного доказательства результат `UNKNOWN`, без слепого повтора |
| Рестарт/смена владельца backend | Принятый запрос завершается позже, старый worker может возобновиться после истечения lease | Проверять протокол владения и отсутствие нового внешнего создания; CAS в БД не объявляется отменой старого HTTP |
| Ошибка чтения/отзыв доступа | Ошибка freeBusy (включая вложенную при HTTP 200) или невозможность сверки исходного календаря | Не объявлять календарь свободным; различать допустимый Relay до создания и неизвестный результат после insert |

Mock проверяет исходный calendar reference и стабильность event ID; число изменяющих запросов контролируется отдельно от числа созданных событий. Повторный insert не должен незаметно «успешно дедуплицироваться» mock-адаптером и скрывать ошибку backend. При этом физическое состояние тестового провайдера не считается собственным хранилищем Gloso: только фиктивные данные, без реальных обращений.

Для `POST /__mock__/next-create` сценарии `DUPLICATE_MATCHED`/`DUPLICATE_MISMATCH` возвращают HTTP 409 с разным маркером существующего события. `HTTP_503_WITHOUT_INSERT`/`HTTP_503_AFTER_INSERT` возвращают одинаковый HTTP 503 при разном состоянии календаря. `/calendar/inspect` возвращает HTTP 404 для `NOT_FOUND`. `POST /__mock__/busy-nested-error` включает для профиля вложенную ошибку чтения при HTTP 200; такой ответ не проходит проверку формата свободного времени.

Для mock Twilio обязательна фикстура: 60 секунд ожидания/телефонного сообщения и 61 секунда подтверждённого AI-участка дают **2 минуты**, не `ceil(121/60) = 3` по полной длительности и не длительность по локальным временам доставки callback. Дополнительная граница: 61 секунда до AI и 60 секунд AI дают **1 минуту**, не 3; нулевой AI при телефонном сообщении даёт 0. Отдельно моделируется отсутствие доказанного AI-участка — `UNKNOWN`, а не 0 (D-080).

Локальный mock принимает техническую фикстуру через `POST /__mock__/call-metadata` на сервере mock и читает её через `POST /calls/inspect`. Ключ — профиль и две фиктивные ссылки `mock-call-<UUIDv4>`/`mock-ai-<UUIDv4>`, заранее связанные с сессией в тестовой БД. Backend с `MOCK_PROVIDER_URL` и локальной БД/Admin выполняет сверку после старта и затем раз в минуту ограниченными порциями: после AI-deadline, в `END_UNCONFIRMED` либо `ENDED/PENDING`. Перед применением результата транзакция сверяет исходную привязку и срок. Mock может вернуть полную телефонную длительность в `incomingSeconds` для проверки исключения этой величины из учёта. Публичный входящий webhook и реальные форматы Twilio этим протоколом не определяются.
