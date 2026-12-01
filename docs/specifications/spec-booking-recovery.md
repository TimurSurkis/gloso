# Ручная сверка неизвестного результата бронирования

Дата: 28 ноября 2026 г. Статус: **инженерный контракт R-03 v0.2 для локального ядра** на основе согласованного порядка ручной проверки. Не реализация и не подтверждение гарантий Google. Основания: D-030–D-031, D-043, D-055, D-057–D-058, D-062, D-064, D-071–D-073 в [реестре решений](../concepts/decision-backend.md).

Реализация 01.12.2026: локальный backend содержит `recovery/check`/`resolve`,
one-shot `booking_recovery_checks`, lease-loss revocation, evidence/dispatch-shape
checks и атомарный `RECOVERY_RESOLVED`; проверено на PostgreSQL + внешнем mock
provider. Это не live Google evidence и не A-/V-приёмка.

Автосверка 01.12.2026: `ReconcileRecovery` (read-only) после `UNKNOWN` делает до трёх безопасных чтений
сразу / +1s / +3s в памяти и применяет только достаточные доказательства той же таблицы правил через общий
`check`→`resolve`; после рестарта один проход `listUnfinished` неистёкших незавершённых BOOKING-операций
(`restartPass` на старте HTTP-сервера), BUSY с живым lease — проверка на окончание lease, без отмены прав;
повторный insert не выполняется, бесконечного polling нет. Подключено в `DispatchBooking` (fire-and-forget
`afterUnknown`) и `main`.

Расширяет [контракт R-01/R-02](spec-call-operation-state.md), не заменяя его единственную первичную операцию и порядок locks. Внешнее fencing в Google не вводится; безопасность обеспечивается запретом второго dispatch и консервативным сохранением gate, когда окончательный отказ недоказуем.

## 1. Когда применяется

Запрос создания визита мог дойти до Google Calendar, но backend не получил определённого результата: например, соединение оборвалось или процесс завершился до фиксации успеха.

По D-057 новые Calendar-бронирования этого автосервиса приостановлены до сверки. Другие автосервисы не блокируются. Неизвестный исход не приравнивается к ошибке и не разрешает дублировать то же обращение через Relay.

По последующему D-064 новые обращения этого автосервиса можно принимать через Relay для ручной проверки, если остальные условия допуска выполнены. Это не повтор исходного неизвестного действия и не подтверждение визита; основной режим Calendar не меняется.

## 2. Что нужно для сверки

До отправки создания назначаются стабильный внешний ID события и минимальное техническое намерение. Для сверки нужен исходный календарь и исходный профиль, а не текущая конфигурация после её изменения. `external_ref` — случайный UUIDv4 без дефисов (32 строчных hex-символа, допустимых в Google base32hex); это не время/хеш содержимого визита.

Непрозрачный ключ операции, технические ссылки и статус относятся к допустимому в принципе состоянию D-043. **Точная схема, источники доверия, срок хранения и юридическое описание ещё не утверждены.** Данные звонящего, время визита и содержимое заявки в техническом реестре не сохраняются.

Последующее D-062 устанавливает проектный верхний срок технического состояния до 7 дней. После удаления ссылок автоматическая проверка по ним уже невозможна; минимальное состояние запрета остаётся до безопасного ручного разрешения. Нельзя обещать восстановить удалённый ID из аудита или считать удаление разрешением начать новую бронь. Подробности — в [`spec-data-and-retention.md`](spec-data-and-retention.md).

В `extendedProperties.private` создаваемого события передаются только `gloso_protocol = booking-v1` и `gloso_operation = <operation_id>` (случайный UUID). Маркер не содержит имени, номера, времени визита, call ID или audit ID и не является секретом/самостоятельным полномочием. `inspectEvent` использует исходные calendar/profile, event ID и ожидаемый маркер. Adapter запрашивает partial response `id,status,extendedProperties/private`, не summary/description/start/end/attendees. Внешние данные разбираются только в памяти, сырой ответ не сохраняется и не попадает в ошибки/логи.

`MATCHED` означает: ID и оба маркера совпали, `status = confirmed`. Чужой/отсутствующий маркер, неподдержанный статус, `cancelled`, `410` или неполный ответ не дают основания снять gate. Изменение/удаление события человеком не разрешает backend создать его заново. Строгое поведение partial response и статусов ещё проверяется в V-04; до проверки неоднозначный ответ — `UNKNOWN`, не успех.

## 3. Предлагаемый порядок действий администратора

1. Получить Telegram-сигнал: какой автосервис требует проверки, категория проблемы и допустимая техническая ссылка. Без данных звонящего, содержимого заявки, сырых ошибок и секретов.
2. Через защищённый административный API получить состояние и версию, выполнить `recovery/check`, затем при достаточном результате — `recovery/resolve` по разделу 10. Эти контракты не принимают содержимое визита.
3. Проверить исходный Google Calendar и результат чтения события по его стабильному ID. При необходимости открыть календарь непосредственно в Google; не копировать содержимое визита в БД, логи или Telegram.
4. Если событие найдено и подтверждена его принадлежность операции, зафиксировать успешное создание и безопасно снять ограничение. Новое событие не создавать.
5. Если установлено, что создание окончательно не произошло и старое действие больше не может завершиться, зафиксировать подтверждённый отказ и снять ограничение. Старый запрос автоматически не отправлять заново; новая попытка требует актуальных данных и обычных проверок.
6. Если исход остаётся неизвестным, ограничение сохраняется. Продолжить сверку или эскалировать проблему провайдеру; одного ручного нажатия «снять блокировку» недостаточно.

Прямое редактирование БД не является штатным способом восстановления. Ручная проверка в Google помогает расследованию, но текст «проверил, записи нет» не заменяет проверяемое сервером основание `resolve`.

## 4. Почему отсутствие события не всегда разрешает продолжить

Один ответ `404` при проверке события не доказывает, что ранее отправленный запрос создания уже прекратился. Завершение локального HTTP-запроса или перезапуск процесса также не отменяют удалённое действие Google.

До снятия ограничения необходимо исключить старые/параллельные действия, которые могут продолжить создание. Локальная блокировка, тайм-аут или истечение lease сами по себе не являются такой гарантией. Возможность доказанного завершения/отказа зависит от реальных контрактов провайдера. Если безопасного основания нет, автоматического снятия ограничения не должно быть.

## 5. Требуется ли перенастройка

Обычный сетевой тайм-аут не требует менять основной режим автосервиса, расписание, календарь, номер или агента. Восстановление состоит в сверке исхода и завершении технической операции.

Если найдена постоянная причина (например, отозванный доступ Google или неверная привязка календаря), исправляется именно она. Затем проверяется доступ интеграции и отдельно разрешается неизвестная операция. Изменение настроек не заменяет сверку и не доказывает отсутствие старого события.

## 6. Уведомления и аудит

- Подтверждённая запись не отменяется из-за сбоя SMS.
- Процедура не вводит восстановление отправки SMS после перезапуска, исключённое D-031, и не разрешает слепую повторную отправку.
- В результате аудита остаются только три значения D-040 либо отсутствие по D-041. Внутреннее состояние сверки не становится четвёртым статусом аудита.
- При отсутствии подтверждённого исхода в аудите нельзя произвольно записать «ошибка» или «запись создана».

## 7. Внешние ограничения и границы контракта

Результат первичной проверки публичных Google-контрактов — в [ревью готовности](../trackers/track-backend-readiness.md#3-что-установлено-по-публичным-контрактам). Пользовательский ID и `extendedProperties.private` документированы; `404` может означать отсутствие доступа; стабильный ID не обещает exactly-once. `owner_version` защищает локальные переходы, но не отменяет HTTP старого worker.

- Публичный контракт Google не даёт выбранного здесь способа доказать окончательное отсутствие эффекта после timeout/потери ответа. **Live-адаптер не выдаёт `CONFIRMED_NOT_CREATED` по отрицательному GET, ожиданию, restart, abort или отсутствию активного worker.** Без нового проверенного основания gate может остаться заблокированным неограниченно; Relay для новых обращений доступен по D-064.
- До пилота V-04 проверяет реальные partial responses, принадлежность, отключение скрытых retries и allowlist конкретных отказов без эффекта. Непроверенный код HTTP сам по себе не становится `REJECTED_NO_CREATE`.
- R-04 задаёт lifecycle/изменение ресурсов, R-05 — остальные DTO и причины Relay, R-06 — полное шифрование/служебные сигналы. Они не меняют исходный ресурс операции и условия освобождения этого gate.

Сначала согласовывается техническая документация; затем на её основе обновляются регламент и политика приватности по D-043. Юридические HTML-файлы этим документом не изменяются.

## 8. Схема gate и краткоживущего результата проверки

Следующий SQL применяется **только вместе с SQL-фрагментом R-01/R-02** в изолированном испытании. Это не миграция backend. `owner_version` монотонно увеличивается в существующей строке gate; её нельзя удалять/создавать заново для сброса версии. Окончательное стирание OFFBOARDING по [R-04](spec-tenant-lifecycle.md#6-оффбординг-и-стирание) удаляет gate вместе с конфигурацией этого выводимого UUID, не позволяя возобновить обслуживание. При переполнении bigint — отказ, не wraparound.

```sql
ALTER TABLE operations ADD CONSTRAINT operation_recovery_identity
  UNIQUE (tenant_id, call_id, operation_id, kind, expires_at);

CREATE TABLE booking_gates (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE RESTRICT,
  state text NOT NULL DEFAULT 'IDLE' CHECK (state IN ('IDLE', 'BUSY', 'RECOVERY_REQUIRED')),
  owner_version bigint NOT NULL DEFAULT 0 CHECK (owner_version >= 0),
  call_id uuid,
  operation_id uuid,
  operation_kind text,
  operation_expires_at timestamptz,
  owner_token uuid,
  lease_until timestamptz,
  FOREIGN KEY (tenant_id, call_id, operation_id, operation_kind, operation_expires_at)
    REFERENCES operations(tenant_id, call_id, operation_id, kind, expires_at) ON DELETE RESTRICT,
  CHECK (
    (state = 'IDLE' AND call_id IS NULL AND operation_id IS NULL AND operation_kind IS NULL
      AND operation_expires_at IS NULL AND owner_token IS NULL AND lease_until IS NULL)
    OR (state IN ('BUSY', 'RECOVERY_REQUIRED') AND call_id IS NOT NULL
      AND operation_id IS NOT NULL AND operation_kind IS NOT NULL AND operation_kind = 'BOOKING'
      AND operation_expires_at IS NOT NULL
      AND ((state = 'BUSY' AND owner_token IS NOT NULL AND lease_until IS NOT NULL
          AND lease_until <= operation_expires_at)
        OR (state = 'RECOVERY_REQUIRED' AND owner_token IS NULL AND lease_until IS NULL)))
    OR (state = 'RECOVERY_REQUIRED' AND call_id IS NULL AND operation_id IS NULL
      AND operation_kind IS NULL AND operation_expires_at IS NULL
      AND owner_token IS NULL AND lease_until IS NULL)
  )
);

CREATE TABLE booking_recovery_checks (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE RESTRICT,
  check_id uuid NOT NULL UNIQUE,
  gate_version bigint NOT NULL CHECK (gate_version >= 0),
  operation_owner_version bigint NOT NULL CHECK (operation_owner_version >= 0),
  call_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  operation_kind text NOT NULL DEFAULT 'BOOKING' CHECK (operation_kind = 'BOOKING'),
  operation_expires_at timestamptz NOT NULL,
  observation text NOT NULL CHECK (observation IN
    ('MATCHED', 'NEVER_AUTHORIZED', 'TERMINAL_NO_CREATE', 'NOT_FOUND', 'MISMATCH', 'UNAVAILABLE')),
  evidence_source text NOT NULL CHECK (evidence_source IN
    ('EVENT_READ', 'DISPATCH_REVOKED', 'DISPATCH_RESPONSE', 'MOCK_TERMINAL')),
  checked_at timestamptz NOT NULL,
  valid_until timestamptz NOT NULL,
  FOREIGN KEY (tenant_id, call_id, operation_id, operation_kind, operation_expires_at)
    REFERENCES operations(tenant_id, call_id, operation_id, kind, expires_at) ON DELETE RESTRICT,
  CHECK (checked_at < valid_until AND valid_until <= checked_at + interval '5 minutes'
    AND valid_until <= operation_expires_at),
  CHECK ((observation = 'MATCHED' AND evidence_source IN ('EVENT_READ', 'DISPATCH_RESPONSE'))
    OR (observation IN ('NOT_FOUND', 'MISMATCH', 'UNAVAILABLE') AND evidence_source = 'EVENT_READ')
    OR (observation = 'NEVER_AUTHORIZED' AND evidence_source = 'DISPATCH_REVOKED')
    OR (observation = 'TERMINAL_NO_CREATE' AND evidence_source IN ('DISPATCH_RESPONSE', 'MOCK_TERMINAL')))
);
CREATE INDEX booking_recovery_checks_expiry ON booking_recovery_checks(valid_until);
```

На tenant хранится только **последняя** проверка, без истории, сырых ответов, введённого администратором текста или копии Calendar reference. `check_id` — случайный UUID, не токен полномочий. `valid_until = min(checked_at + 5 минут, operations.expires_at)` — инженерный срок актуальности; чтение/использование требует `valid_until > now`, физическая очистка следует той же политике D-062/V-06. `checked_at` — технический момент проверки, не час аудита или время визита. Повторы и новые проверки не продлевают срок исходной операции.

CHECK/FK обеспечивают форму и принадлежность, **не достоверность evidence**. Записывать `evidence_source` может только внутренний координатор после указанного наблюдения. Controller не принимает эти поля из JSON. Соответствие gate версии/операции, срок и допустимость перехода проверяются под общим tenant-lock; произвольный SQL UPDATE не является реализацией протокола.

## 9. Единственный dispatch и переходы

Порядок locks — [R-01/R-02](spec-call-operation-state.md#4-порядок-транзакций-и-допуск); `booking_recovery_checks` блокируется после `operations`, до `audit_logs`. Используется время БД, повторно проверенное после получения locks (`clock_timestamp()`), а не устаревшее время начала ожидавшей транзакции. Все изменения ниже атомарны внутри коротких транзакций; HTTP — только между commit.

| Переход | Обязательное условие | Результат |
| --- | --- | --- |
| `IDLE → BUSY` | Новая валидная BOOKING, свободная первичная возможность звонка | `PENDING/PREPARED`, исходные calendar/profile/ID, owner token; gate.version + 1, привязка к операции |
| `PREPARED → AUTHORIZED` | Тот же BUSY gate/version/token и операция PENDING/owner version/token, lease и срок не истекли, финальные проверки пройдены; lifecycle CONFIGURED, config_version/режим актуальны по R-04 | CAS `dispatch_attempt 0 → 1`; право ровно на один вызов createEvent |
| `BUSY → IDLE` | Владелец ещё совпадает; подтверждён CREATED либо окончательный отказ без эффекта/отмена PREPARED через CAS | Атомарный результат операции/сессии/аудита; очистка gate references, recovery_alert_recorded=false (R-06), version + 1 |
| `BUSY → RECOVERY_REQUIRED` | Неизвестный исход, потерян владелец или истёк lease | Операция/сессия UNCERTAIN; gate.version + 1, token/lease gate очищены, ссылки пока сохраняются |
| `RECOVERY_REQUIRED → IDLE` | Неистёкшее достаточное evidence, текущая версия и операция совпали | Атомарный resolve; старый dispatch не переигрывается |
| Прикреплённый `RECOVERY_REQUIRED →` минимальный | Срок операции истёк | Версия + 1; проверка и все references/token/lease удаляются до удаления операции |

Инженерные defaults локального ядра: lease **30 секунд**, без автоматического продления; timeout readBusy/inspectEvent **5 секунд**, createEvent **10 секунд**. Все бюджеты ограничены остающимся сроком операции. Lease/timeout лишь запускают сверку, не доказывают исход. Задержка до авторизации требует повторной проверки временных ограничений слота; просроченный lease не возобновляется новым владельцем для insert. Другие технические budgets допускаются после тестов без изменения правил безопасности.

**Право dispatch не передаётся.** Повтор use case, checker, admin resolve и новый worker никогда не вызывают insert для существующей операции — даже с тем же event ID. Автоповторы SDK/HTTP/proxy, повтор POST после redirect/refresh-auth и обходной retry выключены; adapter должен гарантировать максимум один изменяющий HTTP-вызов на авторизацию. Если это не обеспечено, live Calendar не готов. Один лишь стабильный ID не заменяет это ограничение.

### 9.1. Пауза до и после CAS

- Worker остановился **до** авторизации: checker после lease под tenant-lock проверяет PREPARED и атомарно аннулирует owner token, увеличивает operation.owner_version, переводит status/handling в UNCERTAIN и gate в RECOVERY_REQUIRED. После commit доказательство `NEVER_AUTHORIZED` допустимо: старый worker не сможет пройти единственную CAS. Наблюдение PREPARED **без аннулирования** недостаточно. Для известного конфликта/невалидности до dispatch тот же координатор может сразу атомарно завершить FAILED и освободить gate.
- Worker остановился **после** авторизации, но до HTTP: gate остаётся RECOVERY_REQUIRED после lease. Старый worker всё ещё мог получить право на один insert. Проверка версии непосредственно перед HTTP полезна, но не закрывает паузу между ней и отправкой. Поэтому ни новая версия, ни `NOT_FOUND` не разрешают FAILED/IDLE. Никто другой не отправляет createEvent. Если старый worker продолжит, он выполнит не более одного прежнего insert; gate не был открыт поверх него.
- Запрос уже у провайдера: timeout/abort/рестарт не отменяют запрос. Продолжать только чтением исходного ID. Обнаруженное событие с маркером доказывает эффект единственной попытки; это не основание её повторять. Отсутствие/ошибка доступа оставляют UNKNOWN.

### 9.2. Финальный ответ и сверка

CREATED/REJECTED_NO_CREATE от исходного adapter обрабатываются с неизменной идентичностью авторизованной попытки (`operation_id`, исходный owner token/version), не с текущим календарём. CREATED требует ID/маркер/confirmed-статус из partial response самого insert по тем же правилам раздела 2; неполный ответ — UNKNOWN. При актуальном BUSY ownership исход фиксируется обычной транзакцией. Если gate.version уже изменился, старый callback **не освобождает gate**: координатор может принять его проверенный терминальный факт как evidence для текущей RECOVERY_REQUIRED той же неистёкшей операции и применить общий resolver. Для CREATED это MATCHED/DISPATCH_RESPONSE, для доказанного отказа — TERMINAL_NO_CREATE/DISPATCH_RESPONSE. Это не передача полномочий старому worker и не принятие его произвольного SQL UPDATE.

`TERMINAL_NO_CREATE` допустим только если adapter доказал окончательный отказ **единственного** изменяющего вызова, без принятия/отложенного эффекта и без запланированного retry. Потеря этого доказательства до commit оставляет неопределённость. В mock отдельный доверенный control plane может засвидетельствовать окончательное завершение принятого запроса без эффекта; это `MOCK_TERMINAL`, не доступная в production функция Google. Admin API не принимает mock evidence.

Автоматическая сверка после UNKNOWN делает до трёх безопасных чтений: сразу, затем через 1 и 3 секунды в памяти; после рестарта выполняется один проход неистёкших незавершённых операций. Для BUSY с ещё живым lease проверка планируется на его окончание, не отменяет права преждевременно. Состояние UNCERTAIN/PREPARED с отозванным token позволяет заново проверить факт отзыва и выдать NEVER_AUTHORIZED после истечения прежней проверки, без передачи dispatch. Дополнительная ручная `check` допустима. Конкурентные checker могут дублировать GET, но не insert; перед записью сверки повторно проверяют gate.version, operation и expiry. Устаревшее наблюдение отбрасывается с `RECOVERY_VERSION_CONFLICT`. Автоматический resolver применяет только достаточные доказательства той же таблицы правил; прочие исходы сохраняют gate и требуют технического сигнала, а не бесконечного активного polling.

## 10. Точные административные DTO

Оба маршрута используют отдельный Admin Bearer token (constant-time сравнение), HTTPS, запрет body/access logging и `Cache-Control: no-store`. UUID path `:id` — tenant администратора; JSON — строгий объект без дополнительных полей, максимум **2 KiB**. Числа версий передаются **десятичными строками** `0|[1-9][0-9]*`, не JS Number, диапазон `0..9223372036854775807`. Локальный rate limit — 10 recovery-запросов/минуту на tenant на процесс, `429`; это нагрузочный предохранитель, не межпроцессная блокировка или гарантия безопасности. Общие сетевые limits — R-05.

### `POST /admin/tenants/:id/recovery/check`

Строгое тело: `{ owner_version: decimalString, operation_id: UUID | null }`, оба поля обязательны. Версия берётся из защищённого status, не из Telegram; у минимального gate operation_id = null.

1. Под locks проверить tenant, версию и operation_id; при истечении срока сначала очистить ссылки и увеличить версию, затем вернуть `409 RECOVERY_REFERENCES_EXPIRED` с актуальным минимальным gate. При иной устаревшей версии/операции — `409 RECOVERY_VERSION_CONFLICT`.
2. IDLE → `200 NOT_REQUIRED`. BUSY с живым lease → `409 OPERATION_IN_PROGRESS`, без отмены работающего запроса. BUSY после lease → переход раздела 9 (включая отзыв PREPARED); возвращаемая версия будет новой.
3. В RECOVERY_REQUIRED с неистёкшей ссылкой: безопасное чтение вне транзакции либо доказанное NEVER_AUTHORIZED/терминальное свидетельство. Не выдавать право отправки. Зафиксировать последнюю проверку только после повторного сравнения версии/операции/срока. Уже имеющееся неистёкшее достаточное evidence можно вернуть без замены отрицательным GET; новая противоречащая информация требует разбора, не регресса результата.
4. `check` не освобождает gate и не меняет результат аудита. Его `200` описывает наблюдение, не подтверждение визита. Минимальный gate после очистки → `409 RECOVERY_REFERENCES_EXPIRED`, без обращения в Google.

Выход `200` — tagged union:

- IDLE: `{ status: "NOT_REQUIRED", gate: { state: "IDLE", owner_version, operation_id: null }, check: null }`.
- Проверен: `{ status: "CHECKED", gate: { state: "RECOVERY_REQUIRED", owner_version, operation_id }, check: { check_id, observation, eligible_outcome, valid_until } }`.

`eligible_outcome`: MATCHED → `CONFIRMED_CREATED`; NEVER_AUTHORIZED/TERMINAL_NO_CREATE → `CONFIRMED_NOT_CREATED`; NOT_FOUND/MISMATCH/UNAVAILABLE → `null`. `valid_until` — RFC3339 UTC технической проверки, не времени визита. Ни event ID/calendar reference, ни owner token, ни содержимое события в ответ не включаются; для технической работы достаточно операции/статуса.

### `POST /admin/tenants/:id/recovery/resolve`

Строгое тело: `{ owner_version: decimalString, operation_id: UUID, check_id: UUID, outcome: "CONFIRMED_CREATED" | "CONFIRMED_NOT_CREATED" }`. Свободного текста, boolean «проверил», нового calendar/event ID и доказательства от клиента нет.

Под tenant-lock и установленным порядком row locks:

1. Gate — прикреплённый RECOVERY_REQUIRED с точно совпавшими версией и operation_id. Операция/сессия не истекли, принадлежат tenant/call, операция занимает первичную возможность и её статус UNCERTAIN.
2. Последняя строка проверки совпала по check_id, gate_version, operation_id и operation_owner_version; обе её границы срока актуальны. Достаточное evidence получено только доверенным координатором. Проверяются также dispatch_state/attempt: NEVER_AUTHORIZED требует PREPARED/0 и отозванного token; MATCHED/TERMINAL_NO_CREATE — AUTHORIZED/1. Произвольной комбинации строки и кода исхода недостаточно.
3. `outcome` в точности равен eligible_outcome. Положительный исход: COMPLETED/BOOKED, сессия HANDLED с сохранением primary reference, неистёкший аудит BOOKING_CREATED. Отрицательный: FAILED/REJECTED_NO_EFFECT, сессия OPEN без primary reference; результат аудита ERROR, только если нет более позднего подтверждённого действия, согласно общим правилам аудита. Usage/пилот/активность AI не меняются.
4. Очистить gate до IDLE, сбросить recovery_alert_recorded=false (R-06), увеличить owner_version, удалить evidence **в той же транзакции**. Обновление аудита требует `expires_at > clock_timestamp()` после locks, истёкший/отсутствующий аудит не воссоздаётся, срок не продлевается. Ошибка записи/шифрования откатывает все изменения. После commit не запускать insert или восстановление SMS; потерянный после рестарта текст не получать заново из Google ради resend (D-031).

Успех `200`: `{ status: "RESOLVED", operation_id, outcome, gate: { state: "IDLE", owner_version, operation_id: null } }`. Повтор даже того же resolve после успешного commit возвращает **409 RECOVERY_VERSION_CONFLICT**, не выполняя никаких действий: одноразовая проверка уже потреблена. Повтор не трактуется как новый отрицательный исход; клиент перечитывает status/неистёкший результат операции. Это безопасная идемпотентность эффекта, не обещание идентичного HTTP-ответа.

Остальные ошибки обоих маршрутов: `400 INVALID_REQUEST` (фиксированные пути/коды без значений), `401/403` полномочия, `404 TENANT_NOT_FOUND`, `409 RECOVERY_EVIDENCE_REQUIRED` (в том числе неподходящий outcome или observation), `409 RECOVERY_CHECK_EXPIRED` (проверка отсутствует/заменена/истекла), `409 RECOVERY_REFERENCES_EXPIRED`, `503 DEPENDENCY_UNAVAILABLE` для БД. Невозможность чтения Google при работающей БД — CHECKED/UNAVAILABLE без eligible_outcome, не успешный resolve. Версионный конфликт проверяется раньше lookup check_id. Ошибки `409` возвращают только `{ code, gate: { state, owner_version, operation_id } }`; при истечении ссылок operation_id = null. Не отражать клиентский ID/значение в сообщении ошибки.

## 11. Истечение ссылок и взаимодействие с остальными состояниями

- Каждое использование операции/evidence проверяет срок после locks. На границе `now >= expires_at` её ссылки уже недоступны для `check`, `resolve` и late callback, даже если физическая очистка ещё не запущена.
- Под tenant-lock сначала удалить booking_recovery_checks, затем перевести незавершённый gate в минимальный RECOVERY_REQUIRED с новой версией и всеми nullable-полями NULL; далее удалить дочерние операции/сессию в порядке R-01/R-02. Минимальная строка содержит **только tenant_id, state, owner_version и recovery_alert_recorded (R-06)** — без call/operation/event/calendar, HMAC, профиля, lease, точного времени или ссылки на аудит.
- После этого check/resolve не принимают внешние ID от администратора и не восстанавливают удалённую идентичность из Google, логов, audit или backup. По имеющимся публичным гарантиям безопасный автоматический/ручной resolve через этот API недоступен: `RECOVERY_REFERENCES_EXPIRED`, запрет сохраняется. Это консервативный результат D-057/D-062, а не заявление, что ручная сверка всегда возможна. Для нового доверенного способа tenant-level разрешения нужны отдельный проверенный контракт и ревью; слепой reset не добавляется.
- Конец звонка, списание минут, истечение lease/срока, смена CALENDAR ↔ RELAY и пауза/возобновление не очищают booking gate. RECOVERY_REQUIRED допускает только новые Relay-обращения с причиной `CALENDAR_RECOVERY_REQUIRED`, без поиска/повтора исходной неизвестной операции. BUSY не даёт конкурирующему звонку начать второй insert; полный Tools DTO — R-05.
- Изменение/оффбординг конфигурации не подменяет исходные ссылки и не продлевает их окно; новые привязки не служат доказательством исхода старого запроса. Разрешение recovery не включает tenant, не снимает call/usage recovery и не активирует пилот. Очистка UUID-якоря и переиспользование ресурсов проверяются отдельно в R-04.
- В OFFBOARDING сверка/финальная фиксация остаются допустимы в исходном окне без нового dispatch. После окончательного стирания конфигурации/операционных зависимостей recovery API возвращает `404 TENANT_NOT_FOUND` для выведенного из обслуживания ресурса, даже если UUID-якорь ещё хранится ради аудита. Отсутствующий gate не создаётся заново как IDLE. Удаление конфигурации не служит разрешением назначить её прежний Calendar новому tenant; условия — [R-04](spec-tenant-lifecycle.md#7-отвязка-не-равна-безопасному-переиспользованию).
- Telegram передаёт только tenant UUID, категорию `CALENDAR_RECOVERY_REQUIRED`, безопасный код (`CALENDAR_OUTCOME_UNKNOWN` или `RECOVERY_REFERENCES_EXPIRED`) и `requires_review = true`. Operation/event/call IDs и точное время не пересылаются; детали доступны только через Admin API. Дедупликация/ретенция служебных сигналов — R-06.

Уточнение [R-06](spec-audit-and-service-state.md#6-логические-сигналы-и-telegram): один recovery_alert_recorded на эпизод gate, не новая история сигналов на каждый check/истечение ссылок. Минимальный booking gate сохраняет этот boolean без времён/ID; он не очищается при TTL alert/смене режима и сбрасывается при доказанном IDLE. Дополнительная колонка/constraint находятся в SQL R-06, не в базовом блоке R-03. В Telegram первичного сигнала используется CALENDAR_OUTCOME_UNKNOWN; RECOVERY_REFERENCES_EXPIRED остаётся безопасным recovery API code без обязательного второго Telegram-сообщения. Отрицательный/положительный resolver также обновляет проекцию аудита по общему приоритету R-06, не переписывает ERROR поверх новой неизвестной попытки.

Полные Admin/Tools projections, отдельный replay-envelope исходной операции, лимиты/ошибки и reason для новых Relay-заявок конкретизированы в [R-05](spec-http-api.md). Эти DTO не меняют ни предикаты resolve, ни запрет повторного insert/Relay исходного неизвестного обращения.

## 12. Сценарии проверки R-03

| ID | Сценарий | Ожидается |
| --- | --- | --- |
| G-01 | Два процесса пытаются занять IDLE | Один BUSY/одна операция; tenant независимы |
| G-02 | Пауза PREPARED, lease истёк, check отозвал владельца | NEVER_AUTHORIZED; старый CAS не проходит, createEvent = 0; resolve отрицательный допустим |
| G-03 | Пауза сразу после AUTHORIZED, check получает NOT_FOUND | Отрицательный resolve запрещён; gate сохраняется, поздний единственный insert не повторяется |
| G-04 | Запрос принят mock, event ещё отсутствует | NOT_FOUND не освобождает; после INSERT_FINISHED положительная сверка без второго insert |
| G-05 | Успех/отказ получен старым worker после изменения gate.version | Старый gate CAS не проходит; доверенный факт проходит общий evidence/resolver, если операция ещё актуальна |
| G-06 | MATCHED против чужого marker/cancelled/ошибки доступа/409/5xx | Только подтверждённый MATCHED даёт positive evidence; остальное не означает слот-конфликт/окончательный отказ |
| G-07 | Resolve с чужим check_id/операцией, старой версией, иным outcome, после 5 минут | Без освобождения; фиксированный безопасный 409 |
| G-08 | Два одинаковых resolve одновременно, затем новая BOOKING | Один commit; второй 409, новая версия/операция не освобождается старым resolve |
| G-09 | Срок 7 дней истёк во время GET/ожидания lock | Evidence не сохраняется/не применяется; ссылки удаляются, минимальный gate остаётся |
| G-10 | Ошибка аудита/SQL посреди resolve; audit уже истёк | Ошибка откатывает весь resolve; истёкший audit не читается/не воссоздаётся, expiry не продлевается |
| G-11 | UNKNOWN, restart, смена режима, новый звонок Relay | Старое обращение не дублируется; режим/usage не сбрасываются, новое Relay допустимо при допуске |
| G-12 | Mock доказал терминальный отказ; live имеет только timeout + 404 | В mock отрицательная сверка допустима только по терминальному свидетельству; live сохраняет UNKNOWN |

SQL-фрагмент и локальные fixtures проверяются отдельно от приложения. G-01–G-12/A-17–A-20/A-29 требуют реализации с двумя процессами backend и независимым управляемым mock; V-04 остаётся живым барьером. Наличие этой спецификации не отмечает их пройденными.

## 13. Документарная проверка

28.11.2026 SQL-блоки R-01/R-02 и раздела 8 извлечены из Markdown без изменения и выполнены совместно в новом временном PostgreSQL **16.15**: отдельный Unix socket в случайном каталоге `/tmp/opencode`, без TCP и без рабочего `DATABASE_URL`. Использованы только фиктивные UUID и пустые FK-якоря tenants/audit_logs. Сервер штатно остановлен, временный кластер удалён.

Пройдены **60 SQL-проверок**: 30 прежних R-01/R-02 и **30 дополнительных** для gate/evidence, включая tenant/тип BOOKING, целостность nullable-ссылок, lease/expiry, единственность последней проверки, соответствие observation/source (включая поздний CREATED), срок до 5 минут и исходного expiry, однократную авторизацию, отзыв PREPARED, запрет освобождения по NOT_FOUND/неверному check/старой версии/истёкшим данным, положительный и подтверждённый отрицательный release, повтор resolve и очистку ссылок. Негативные schema-проверки проверяют SQLSTATE 23505/23503/23514; проверка release — тестовый SQL-паттерн предикатов, **не полная application-транзакция** с шифрованием/аудитом.

Отдельная конечная модель исследовала **61 состояние / 144 перехода**: авторизация против отзыва PREPARED, возобновление уже авторизованного worker, отложенный эффект провайдера, задержанный GET, терминальный отказ, истечение проверки и удаление ссылок. Во всех достижимых состояниях этой модели: максимум один dispatch; IDLE не достигается при неиспользованном старом праве отправки/незавершённом внешнем запросе; удаление ссылок не создаёт разрешающего evidence. Модель не охватывает весь runtime, сетевые гарантии Google, вторую операцию, все DTO и реальную конкурентность PostgreSQL/backend.

Вспомогательные скрипты проверки находятся в текущем окружении `/tmp/opencode/gloso-state-review.py` и `/tmp/opencode/gloso-recovery-model.py`; это временные инструменты ревью, не тестовый комплект репозитория. При реализации сценарии следует перенести в повторяемые тесты проекта. Backend-код, миграции и живые интеграции этим ревью не создавались; A-/V-сценарии не отмечены выполненными.
