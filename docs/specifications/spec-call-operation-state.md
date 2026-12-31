# Состояния звонка, расхода и единственной операции

Дата: 28 ноября 2026 г. Статус: **инженерный контракт v0.1 для локального ядра**, не реализация и не новое продуктовое решение. Конкретизирует R-01/R-02 из [ревью готовности](../trackers/track-backend-readiness.md). Основания: D-009, D-031, D-035–D-036, D-041, D-043, D-056, D-058, D-060–D-062, D-073, D-078–D-080.

Протокол booking gate и безопасного ручного resolve конкретизирован в [контракте R-03](spec-booking-recovery.md), конфигурация/lifecycle — в [R-04](spec-tenant-lifecycle.md), HTTP DTO — в [R-05](spec-http-api.md), шифрование/служебные сигналы — в [R-06](spec-audit-and-service-state.md). Контракт не обещает exactly-once во внешнем Google/Twilio.

## 1. Независимые состояния

`call_sessions` содержит три независимых оси, а не один статус «звонок успешен»:

| Ось | Значения | Значение |
| --- | --- | --- |
| Активность AI `ai_state` | `ADMITTED`, `ACTIVE`, `END_UNCONFIRMED`, `ENDED`, `REJECTED` | Допуск, доказанное подключение, необходимость сверки конца, доказанный конец, отказ в новом допуске |
| Учёт `usage_state` | `PENDING`, `SETTLED`, `NOT_APPLICABLE` | Длительность ещё неизвестна; фактические целые минуты однократно учтены; AI-допуск отклонён и учёт этой строки не применим |
| Обращение `handling_state` | `OPEN`, `IN_PROGRESS`, `UNCERTAIN`, `HANDLED` | Нет занимающей возможность операции; первичная операция выполняется; её исход неизвестен; подтверждён Calendar или принятие Relay |

Отдельный `ai_presence = UNKNOWN / CONNECTED / NOT_CONNECTED` различает отсутствие доказательства AI и доказанное отсутствие подключения. Он не определяется по наличию записи/Relay. `charged_minutes` — nullable целое; `NULL` не эквивалентен 0.

Переходы активности:

- Новый разрешённый допуск → `ADMITTED`; доказанное подключение → `ACTIVE`.
- Истечение локального deadline, потеря события или сомнение в активности → `END_UNCONFIRMED`, но не `ENDED`.
- Доказанный конец из Twilio-данных именно AI-участка → `ENDED`. Он может прийти раньше connected-события; авторитетный финальный результат устанавливает факты подключения/отсутствия подключения и не требует искусственно разыгрывать события в порядке доставки.
- `ENDED` не возвращается в активность от позднего connected-события. Одинаковое повторное завершение — no-op; противоречащие финальные данные требуют сверки, не нового списания.
- `REJECTED` не превращается в допуск после активации пилота/возобновления. Новому физическому звонку нужен новый подтверждённый источник идентичности.

Переходы учёта:

- Факт конца без достоверных AI-секунд сохраняет `PENDING` (D-079).
- Проверенный финальный результат с AI-секундами вычисляет `ceil(ai_seconds / 60)` в памяти, затем атомарно переводит `PENDING → SETTLED`, увеличивая `pilot_usage.used_minutes` ровно один раз.
- Доказанное отсутствие AI при закрытом допуске: `ENDED`, `NOT_CONNECTED`, `SETTLED`, 0 минут; аудит AI-разговора не создаётся.
- Подтверждённый AI-разговор длительностью 0 секунд: `ENDED`, `CONNECTED`, `SETTLED`, 0 минут; факт AI учитывается в аудите. Это не тот же случай, что неизвестная длительность.
- Для `REJECTED` применяется `NOT_APPLICABLE`, `charged_minutes = NULL`; эта строка не является доказательством фактически состоявшегося AI.

Завершение звонка не отменяет уже допущенное внешнее действие. Новое обращение после `ENDED` не начинается; завершающая фиксация уже запущенного Calendar/Relay и уведомление о созданной записи допускаются в рамках прежнего workflow без нового обращения.

## 2. Минимальные данные и срок

Ни одно поле ниже не содержит контакт, марку/модель, проблему, пожелание/время визита, slot token, тело SMS, хеш персонального содержимого или сырой webhook. Точные AI-секунды и пара точных меток начала/конца не сохраняются: для аудита достаточно UTC-часов, для usage — целых минут. Точное `first_seen_at` является техническим началом окна, не временем визита.

- `provider_profile_ref` — имя конфигурационного профиля, не секрет. `provider_call_ref` и `provider_ai_ref` нужны только для проверенной сверки Twilio; локальные fixtures используют случайные фиктивные ссылки. Состав реальных ссылок ещё подтверждается V-02/V-03.
- `voice_finish_requested` отмечает запрос отбоя в прежнем голосовом маршруте и сам по себе не доказывает завершение. Для профиля `twilio-ie1` непустые ссылки на входящий звонок и AI-участок уникальны каждая в своей колонке.
- `voice_runtime` фиксирует выбранный маршрут нового звонка. Для `media-streams` в `provider_ai_ref` хранится проверенный `StreamSid` вместе со служебным именем потока (`media_stream_name`) и адресом уведомлений (`media_status_url`). Эти поля удаляются с сессией в пределах того же семидневного окна.
- `admission_key` — HMAC-SHA256 от домена ключа, профиля и технической идентичности входящего звонка. Не от номера звонящего. `operation_key` описан в разделе 6. Ключи потенциально псевдонимны.
- `expires_at = first_seen_at + 7×24h`; повторное событие не меняет начало/конец окна. `operations.expires_at` равно сроку сессии: дочерняя SMS-операция не продлевает техническую цепочку.
- `ai_start_hour`/`ai_end_hour` — начала UTC-часов по проверенным исходным событиям, а не по времени доставки. `audit_id` существует только как краткоживущая связь из сессии.

`call_gates` — одна строка на tenant для вместимости AI. После удаления неразрешённой сессии в ней может остаться только `RECOVERY_REQUIRED` и версия без call ID, ссылок, lease и точного времени звонка. Это минимальное состояние запрета, а не продолжение хранения удалённой сессии. Аналогично `pilot_usage.usage_recovery_required` — только признак невозможности проверить агрегат после удаления незавершённого учёта, без ссылки на звонок или оценочных минут. Эти минимальные состояния доступа не имеют автоматического reset; их правовое описание и очистка при оффбординге относятся к V-06/V-08 и R-04.

## 3. Проект SQL-ограничений

Это проверяемый фрагмент для будущих Drizzle-миграций, **не команда миграции рабочего проекта**. Предполагаются UUID-якорь `tenants(id)` и `audit_logs(audit_id, tenant_id)` с `UNIQUE(tenant_id, audit_id)`; полная схема этих таблиц задаётся R-04/R-06. Первоначальное испытание использовало пустые FK-якоря; совместная проверка R-06 использует полную схему. Дополнительные audit_state/alert flags из R-06 обязательны для полной модели, хотя не входят в этот исторически проверенный базовый блок.

```sql
CREATE TABLE pilot_usage (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE RESTRICT,
  activated_at timestamptz,
  ends_at timestamptz,
  minutes_limit integer NOT NULL DEFAULT 40 CHECK (minutes_limit > 0),
  used_minutes bigint NOT NULL DEFAULT 0 CHECK (used_minutes >= 0),
  usage_recovery_required boolean NOT NULL DEFAULT false,
  CHECK ((activated_at IS NULL) = (ends_at IS NULL)),
  CHECK (ends_at IS NULL OR ends_at > activated_at)
);

CREATE TABLE call_sessions (
  call_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  provider_profile_ref text NOT NULL,
  admission_key bytea NOT NULL CHECK (octet_length(admission_key) = 32),
  idempotency_key_id text NOT NULL,
  provider_call_ref text,
  provider_ai_ref text,
  voice_runtime text CHECK (voice_runtime IN ('sip', 'media-streams')),
  media_stream_name text,
  media_status_url text,
  voice_finish_requested boolean NOT NULL DEFAULT false,
  ai_state text NOT NULL CHECK (ai_state IN
    ('ADMITTED', 'ACTIVE', 'END_UNCONFIRMED', 'ENDED', 'REJECTED')),
  ai_presence text NOT NULL DEFAULT 'UNKNOWN' CHECK (ai_presence IN
    ('UNKNOWN', 'CONNECTED', 'NOT_CONNECTED')),
  usage_state text NOT NULL CHECK (usage_state IN
    ('PENDING', 'SETTLED', 'NOT_APPLICABLE')),
  charged_minutes integer CHECK (charged_minutes >= 0),
  handling_state text NOT NULL DEFAULT 'OPEN' CHECK (handling_state IN
    ('OPEN', 'IN_PROGRESS', 'UNCERTAIN', 'HANDLED')),
  primary_operation_id uuid,
  primary_operation_kind text CHECK (primary_operation_kind IN ('BOOKING', 'RELAY_SMS')),
  ai_start_hour timestamptz,
  ai_end_hour timestamptz,
  audit_id uuid,
  first_seen_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  ai_deadline_at timestamptz,
  start_owner_token uuid,
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  UNIQUE (tenant_id, call_id),
  UNIQUE (tenant_id, call_id, expires_at),
  UNIQUE (provider_profile_ref, admission_key),
  FOREIGN KEY (tenant_id, audit_id) REFERENCES audit_logs(tenant_id, audit_id)
    ON DELETE RESTRICT,
  CHECK ((media_stream_name IS NULL AND media_status_url IS NULL
      AND (voice_runtime IS DISTINCT FROM 'media-streams' OR provider_ai_ref IS NULL))
    OR (voice_runtime IS NOT DISTINCT FROM 'media-streams' AND provider_profile_ref = 'twilio-ie1'
      AND provider_call_ref IS NOT NULL AND provider_call_ref ~* '^CA[0-9a-f]{32}$'
      AND provider_ai_ref IS NOT NULL AND provider_ai_ref ~* '^MZ[0-9a-f]{32}$'
      AND media_stream_name IS NOT NULL AND media_stream_name ~ '^gloso-[a-f0-9]{32}$'
      AND media_status_url IS NOT NULL)),
  CHECK (expires_at > first_seen_at AND expires_at <= first_seen_at + interval '168 hours'),
  CHECK ((handling_state = 'OPEN' AND primary_operation_id IS NULL AND primary_operation_kind IS NULL)
    OR (handling_state <> 'OPEN' AND primary_operation_id IS NOT NULL AND primary_operation_kind IS NOT NULL)),
  CHECK ((usage_state = 'SETTLED' AND charged_minutes IS NOT NULL AND ai_state = 'ENDED'
      AND ai_presence IN ('CONNECTED', 'NOT_CONNECTED'))
    OR (usage_state <> 'SETTLED' AND charged_minutes IS NULL)),
  CHECK ((ai_state = 'REJECTED') = (usage_state = 'NOT_APPLICABLE')),
  CHECK (ai_presence <> 'NOT_CONNECTED' OR charged_minutes IS NULL OR charged_minutes = 0),
  CHECK (ai_state <> 'ACTIVE' OR ai_presence = 'CONNECTED'),
  CHECK (ai_presence <> 'CONNECTED' OR ai_start_hour IS NOT NULL),
  CHECK (ai_end_hour IS NULL OR ai_state = 'ENDED'),
  CHECK (ai_start_hour IS NULL OR ai_start_hour =
    (date_trunc('hour', ai_start_hour AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')),
  CHECK (ai_end_hour IS NULL OR ai_end_hour =
    (date_trunc('hour', ai_end_hour AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')),
  CHECK (ai_start_hour IS NULL OR ai_end_hour IS NULL OR ai_end_hour >= ai_start_hour)
);

CREATE UNIQUE INDEX one_unfinished_ai_per_tenant ON call_sessions(tenant_id)
  WHERE ai_state IN ('ADMITTED', 'ACTIVE', 'END_UNCONFIRMED');
CREATE INDEX unsettled_usage_per_tenant ON call_sessions(tenant_id)
  WHERE ai_state = 'ENDED' AND usage_state = 'PENDING';
CREATE INDEX call_sessions_expiry ON call_sessions(expires_at);
CREATE UNIQUE INDEX call_twilio_parent ON call_sessions(provider_call_ref)
  WHERE provider_profile_ref = 'twilio-ie1' AND provider_call_ref IS NOT NULL;
CREATE UNIQUE INDEX call_twilio_child ON call_sessions(provider_ai_ref)
  WHERE provider_profile_ref = 'twilio-ie1' AND provider_ai_ref IS NOT NULL;

CREATE TABLE call_gates (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE RESTRICT,
  state text NOT NULL DEFAULT 'IDLE' CHECK (state IN ('IDLE', 'BUSY', 'RECOVERY_REQUIRED')),
  call_id uuid,
  owner_version bigint NOT NULL DEFAULT 0 CHECK (owner_version >= 0),
  lease_until timestamptz,
  FOREIGN KEY (tenant_id, call_id) REFERENCES call_sessions(tenant_id, call_id)
    ON DELETE RESTRICT,
  CHECK ((state = 'BUSY' AND call_id IS NOT NULL)
    OR (state IN ('IDLE', 'RECOVERY_REQUIRED') AND call_id IS NULL AND lease_until IS NULL))
);

CREATE TABLE operations (
  operation_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  call_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('BOOKING', 'RELAY_SMS', 'BOOKING_SMS')),
  operation_key bytea NOT NULL CHECK (octet_length(operation_key) = 32),
  status text NOT NULL CHECK (status IN ('PENDING', 'COMPLETED', 'FAILED', 'UNCERTAIN')),
  parent_operation_id uuid,
  parent_kind text,
  provider_profile_ref text NOT NULL,
  calendar_ref text,
  external_ref text,
  result_code text CHECK (result_code IN
    ('BOOKED', 'SLOT_CONFLICT', 'STALE_SLOT', 'CALENDAR_UNAVAILABLE_BEFORE_CREATE',
     'ACCEPTED_BY_PROVIDER', 'REJECTED_NO_EFFECT', 'NOT_SENT', 'PENDING_VERIFICATION')),
  owner_token uuid,
  owner_version bigint NOT NULL DEFAULT 0 CHECK (owner_version >= 0),
  dispatch_state text NOT NULL DEFAULT 'PREPARED'
    CHECK (dispatch_state IN ('PREPARED', 'AUTHORIZED')),
  dispatch_attempt integer NOT NULL DEFAULT 0 CHECK (dispatch_attempt BETWEEN 0 AND 3),
  first_seen_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  UNIQUE (tenant_id, operation_key),
  UNIQUE (tenant_id, call_id, operation_id, kind),
  FOREIGN KEY (tenant_id, call_id, expires_at)
    REFERENCES call_sessions(tenant_id, call_id, expires_at) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, call_id, parent_operation_id, parent_kind)
    REFERENCES operations(tenant_id, call_id, operation_id, kind) ON DELETE RESTRICT,
  CHECK (first_seen_at < expires_at AND expires_at <= first_seen_at + interval '168 hours'),
  CHECK ((kind = 'BOOKING_SMS' AND parent_operation_id IS NOT NULL AND parent_kind IS NOT NULL AND parent_kind = 'BOOKING')
    OR (kind <> 'BOOKING_SMS' AND parent_operation_id IS NULL AND parent_kind IS NULL)),
  CHECK (kind <> 'BOOKING' OR (calendar_ref IS NOT NULL AND external_ref IS NOT NULL)),
  CHECK (kind <> 'BOOKING' OR
    (char_length(external_ref) BETWEEN 5 AND 1024 AND external_ref ~ '^[0-9a-v]+$')),
  CHECK (kind = 'BOOKING' OR calendar_ref IS NULL),
  CHECK (status <> 'PENDING' OR owner_token IS NOT NULL),
  CHECK (status <> 'COMPLETED' OR dispatch_state = 'AUTHORIZED'),
  CHECK (status <> 'COMPLETED' OR (result_code IS NOT NULL
    AND ((kind = 'BOOKING' AND result_code = 'BOOKED')
      OR (kind IN ('RELAY_SMS', 'BOOKING_SMS') AND result_code = 'ACCEPTED_BY_PROVIDER')))),
  CHECK ((status IN ('PENDING', 'UNCERTAIN')
      AND (result_code IS NULL OR result_code = 'PENDING_VERIFICATION'))
    OR status = 'COMPLETED'
    OR (status = 'FAILED' AND (result_code IS NULL
      OR (kind = 'BOOKING' AND result_code IN
        ('SLOT_CONFLICT', 'STALE_SLOT', 'CALENDAR_UNAVAILABLE_BEFORE_CREATE', 'REJECTED_NO_EFFECT'))
      OR (kind IN ('RELAY_SMS', 'BOOKING_SMS') AND result_code IN ('REJECTED_NO_EFFECT', 'NOT_SENT'))))),
  CHECK ((dispatch_state = 'PREPARED' AND dispatch_attempt = 0)
    OR (dispatch_state = 'AUTHORIZED' AND dispatch_attempt >= 1)),
  CHECK (kind <> 'BOOKING' OR dispatch_attempt <= 1)
);

CREATE UNIQUE INDEX one_primary_claim_per_call ON operations(tenant_id, call_id)
  WHERE kind IN ('BOOKING', 'RELAY_SMS') AND status IN ('PENDING', 'UNCERTAIN', 'COMPLETED');
CREATE UNIQUE INDEX one_notification_per_booking ON operations(parent_operation_id)
  WHERE kind = 'BOOKING_SMS';
CREATE INDEX operations_expiry ON operations(expires_at);

ALTER TABLE call_sessions ADD CONSTRAINT call_primary_operation_fk
  FOREIGN KEY (tenant_id, call_id, primary_operation_id, primary_operation_kind)
  REFERENCES operations(tenant_id, call_id, operation_id, kind) ON DELETE RESTRICT;
```

`used_minutes <= minutes_limit` намеренно отсутствует: 39 минут до допуска и 3 минуты текущего разговора могут дать 42. `minutes_limit` не меняется через Admin API первого релиза. При повторной активации возвращаются прежние даты/расход, а не выполняется новый INSERT с обнулением.

FK защищают tenant/call принадлежность, partial UNIQUE — один незавершённый AI на tenant и **одну незавершённую либо успешную первичную операцию** на разговор. Две неуспешные попытки разных слотов допускаются. Дочерний `BOOKING_SMS` не занимает вторую первичную возможность и может существовать только с родителем типа `BOOKING` своего разговора.

CHECK/FK не проверяют всю историю переходов и статус родителя при отправке SMS. Это проверяется координатором под блокировками, а не обещается одним SQL CHECK. Прямые произвольные UPDATE из controllers запрещены. Старое значение `expires_at` неизменно в application/repository API; схема не предоставляет «продление» технических строк.

## 4. Порядок транзакций и допуск

Все изменяющие сценарии одного tenant используют `pg_advisory_xact_lock(hashtext(tenant_id::text))` до row locks. Фиксированный порядок: `tenants` → `tenant_config` → `services` (при необходимости, по UUID) → `pilot_usage` → `call_gates` → `call_sessions` → `booking_gates` (если нужен) → `operations` → `booking_recovery_checks` (если нужна) → `audit_logs` → `admin_actions` → `technical_alerts` → `tenant_create_keys`. Однотипные строки блокируются по UUID; резервирование crypto-budget отдельно завершается до tenant-транзакции по [R-06](spec-audit-and-service-state.md#7-порядок-locks-очистка-и-ротация). Сценарий может пропустить ненужные строки, но не менять порядок. Пакетная очистка обрабатывает tenant по одному в стабильном порядке UUID; нет HTTP внутри транзакции. Сроки проверяются повторно по времени БД после получения locks, не по устаревшему началу ожидавшей транзакции.

Новый допуск:

1. Adapter проверяет подлинность, свежесть и доверенную идентичность Twilio-звонка. Одна подпись без доказательства свежести/текущего состояния не разрешает создавать новый admission для старого CallSid после очистки. Для mock используется явное техническое событие; реальное доказательство — V-02.
2. Под tenant-lock найти запись по `(provider_profile_ref, admission_key)` в пределах срока. Повтор возвращает прежнее решение/технический контекст, но не запускает вторую AI-сессию. Для `REJECTED`/`ENDED` нельзя выдать новую команду старта.
3. Для нового звонка проверить существование полной для выбранного режима `tenant_config` с lifecycle CONFIGURED по [R-04](spec-tenant-lifecycle.md#1-uuid-якорь-отдельно-от-конфигурации), административную паузу, активацию, `now < ends_at`, `used_minutes < minutes_limit`, gate `IDLE`, отсутствие неразрешённого учёта. Неполнота — `CONFIGURATION_INCOMPLETE`, не исчерпание пилота; OFFBOARDING/пустой UUID-якорь не разрешают новый допуск. Причины отказа внутренние; телефонное сообщение не раскрывает баланс.
4. Допуск не проверяем достоверно при `usage_recovery_required = true` либо существующем `ENDED + PENDING`: вернуть безопасный код `USAGE_UNRESOLVED`, без изменения расхода/срока (fail-closed D-056). Это не объявление пилота оконченным, не административная пауза и не возврат минут.
5. Успех: создать `ADMITTED + PENDING + OPEN`, закрепить первоначальный `start_owner_token`, занять `call_gates.BUSY`, увеличить версию, commit. Только исходный владелец впервые запускает подключение после commit. Повтор HTTP/admission не становится новым владельцем внешней регистрации.

В первом релизе **не вводится оценочный резерв минут**: вместимость 1 держится до доказанного конца и фиксации учёта либо безопасного состояния незавершённого учёта. Общая будущая политика вместимости/резервов остаётся точкой расширения `access`, не влияет сейчас на согласованный порог 40 минут. Локальный deadline служит сигналом сверки, не основанием освобождения.

Если исход регистрации AI неизвестен, не регистрировать заново вслепую и не освобождать gate по timeout. Реальные гарантии регистрации/Twilio и авторизация повторного ответа телефонии остаются V-01/V-02; локальный mock обязан удерживать неопределённость.

## 5. Завершение и незавершённый расход

Проверенный `completeCall`/результат `CallLifecyclePort` использует Twilio-привязку AI-участка по D-080. Под tenant-lock проверяются срок строки, принадлежность, версия и факты; точные секунды вычисляются/проверяются в памяти.

- Если конец доказан, но секунды неизвестны: `ai_state = ENDED`, `usage_state = PENDING`, `charged_minutes = NULL`, фиксируется известный UTC-час конца; освобождается только gate этой сессии по call ID и версии. Следующие новые допуски остаются fail-closed по `USAGE_UNRESOLVED`, пока расход нельзя проверить. Алерт не подставляет 0 минут.
- Если конец и секунды известны: в **одной** короткой транзакции `PENDING → SETTLED`, записать целые минуты и увеличить usage, освободить свой gate, обновить неистёкший аудит. Нельзя сначала освободить ёмкость, а потом отдельным запросом списать минуты.
- Если событие повторилось с тем же финальным значением: return без нового увеличения. Несовпадающее финальное значение не исправляет баланс автоматически и не превращается в компенсацию; техническая сверка/сигнал, без нового списания и без скрытого возврата по D-075.
- Данные окончательного начала/конца достаточны для пропущенного connected-события только если adapter подтвердил, что это именно AI-участок. Конец всего телефонного звонка не создаёт выдуманный AI-разговор.
- Аудит неистёкший — обновить в пределах D-073; отсутствующий/истёкший аудит не воссоздавать ради позднего события. Отсутствие аудита не разрешает второе списание и не отменяет подтверждённый расход в разрешённом техническом окне.

Ошибки шифрования/SQL при атомарном завершении откатывают агрегат вместе с признаком учёта. Рестарт повторяет сверку, но не списание по локальному таймеру. Подготовка ключей, полный AES-GCM/AAD codec, audit_state NONE/LINKED/DETACHED и атомарная проекция outcome заданы [R-06](spec-audit-and-service-state.md#4-атомарные-обновления-и-поздние-факты); техническое завершение и списание не получают независимых «успешных» commit. Ротация admission HMAC проверяет ещё допустимые поколения ключей до создания новой сессии; operation key всегда вычисляется закреплённым ключом существующей сессии.

Сравнение повторного final из раздела 5 ограничено **сохраняемой проекцией**: ai_presence, известные UTC start/end hours и charged_minutes. Adapter выдаёт KNOWN секунды для settlement только как проверенное окончательное значение, не промежуточную оценку; неизвестные часы не выдумываются из receipt-time. Известные ENDED/AI-секунды при отсутствующем verified end hour могут завершить usage, но bucket аудита остаётся временным от start до достоверного уточнения. Уже известные часы не переписываются противоречащим final. Например, 59 и 60 секунд в тех же часах дают одинаковую сохранённую минуту: backend **не способен обнаружить** их различие после потери памяти и не хранит seconds/hash точного времени ради этого. 60 против 61 секунды дают разные минуты и обнаружимый конфликт; нового списания/автокоррекции нет. Проверка провайдерской финальности остаётся V-02/V-03, не обещание точного replay-diff по удалённым данным.

## 6. Одна первичная операция разговора

Первичные типы: `BOOKING` либо `RELAY_SMS`. `BOOKING_SMS` — уведомление о результате BOOKING, а не второе обращение.

Ключи — HMAC-SHA256 с доменным разделением и однозначной сериализацией:

- booking: `call_id + service_id + start_utc + end_utc` из проверенного slot token; **без** строки токена, `exp`, `issued_at`, TTL или персонального содержимого;
- relay: `call_id + RELAY_SMS`, не хеш текста заявки/телефона;
- booking SMS: `parent_operation_id + BOOKING_SMS`.

`idempotency_key_id` закрепляется за сессией и выбирает ключ из secret store на время её окна, чтобы ротация не изменила логическую идентичность операции. Нужный ключ не найден — безопасный отказ, не генерация нового operation key.

Под tenant-lock и блокировкой сессии:

1. Проверить доверенный контекст. Неполные/невалидные данные D-078 не создают строку operations и не меняют `OPEN`.
2. Найти операцию по стабильному ключу до инициирования нового внешнего действия. `COMPLETED`/`FAILED` возвращают прежний технический исход; `PENDING`/`UNCERTAIN` — ожидающий/неизвестный. HTTP envelope — только `OPERATION_REPLAY` с `result_scope = ORIGINAL_OPERATION` по [R-05](spec-http-api.md#10-повторы-tools-и-неизвестный-исход), без повторного dispatch. Результат не относится к новому времени/контакту/intent из изменённых аргументов; hash персонального содержимого ради сравнения не сохраняется.
3. Если ключ другой, а `handling_state = HANDLED` — `CALL_ALREADY_HANDLED`. Если `IN_PROGRESS`/`UNCERTAIN` — `PENDING_VERIFICATION`, без нового BOOKING или Relay.
4. Для нового действия требуется действующая AI-сессия и tenant_config.lifecycle = CONFIGURED. Создать `operations.PENDING`, `dispatch_state = PREPARED`, нового владельца и, для BOOKING, стабильный event ID/исходный calendar/profile и занятый booking gate в той же транзакции. Сессию перевести `OPEN → IN_PROGRESS`, установить primary reference. Commit до HTTP.
5. Вне транзакции проверить условия создания. Перед изменяющим запросом отдельная короткая CAS-транзакция разрешает dispatch только текущему owner: `PREPARED → AUTHORIZED`, `dispatch_attempt = 1`; для BOOKING проверяются также актуальные config_version/режим, для всех новых авторизаций — lifecycle CONFIGURED. Проигравший CAS не вызывает провайдера. Для Calendar только один insert этой попытки; повторный вызов use case после рестарта может только сверять.
6. `COMPLETED` первичной операции → `HANDLED`; неизвестный исход → `UNCERTAIN` у операции и сессии; `FAILED` при доказанном отсутствии внешнего эффекта → `OPEN` с очищенным primary reference. Обновления проверяют owner/version и выполняются атомарно. Calendar gate освобождается только по условиям R-03, не по одному статусу локального HTTP.

Перевод в `FAILED` допустим только при доказанном отсутствии результата **и невозможности более позднего действия прежнего владельца**. `dispatch_state = PREPARED` сам по себе не доказывает, что живой старый worker не сможет перейти к dispatch после паузы; аннулирование его прав выполняется тем же CAS-протоколом. Авторизованный/возможно отправленный HTTP не отменяется сменой версии в БД: без достаточного доказательства остаётся `UNCERTAIN`, дальнейшее разрешение — R-03.

После известного отказа другой слот может создать новую BOOKING-попытку, если сессия активна и старое действие точно не создало визит. Повтор того же стабильного ключа не повторяет неуспешный внешний запрос. Relay имеет один логический ключ на разговор: технические SMS-повторы происходят внутри его операции, а не независимыми tool calls с изменённым текстом.

Завершение звонка и запись результата операции используют одинаковый порядок locks: гонка конца и нового tool call либо успевает зафиксировать намерение до конца, либо получает отказ в новом действии. Уже зафиксированное намерение может завершиться; отпускать возможность второму обращению по одному концу звонка нельзя.

## 7. SMS как часть операции, не долговечная очередь

- После подтверждённого BOOKING его `COMPLETED`, `HANDLED` и приоритет `BOOKING_CREATED` фиксируются независимо от SMS. Дочерний BOOKING_SMS создаётся только для подтверждённого родителя, под тем же порядком блокировок; его unique parent не позволяет два независимых уведомления.
- Получатель и текст фиксируются в памяти исходного workflow. В БД сохраняются только профиль, ключ, статус и при необходимости внешний технический reference; не сохраняется snapshot телефона сотрудника или текст. Изменение конфигурации во время повтора не меняет получателя этой логической отправки.
- `ACCEPTED` → `COMPLETED`, без повторного send; для Relay это `HANDLED` и `RELAY_SENT`, но не обещание доставки. `UNKNOWN` → `UNCERTAIN`; один timeout не открывает новое обращение.
- Только доказанный временный отказ **без принятия** разрешает тому же живому владельцу следующий in-memory send после 1/3 секунды; `dispatch_attempt` растёт CAS до 3, `dispatch_state` остаётся AUTHORIZED. Это не новый operation key. Постоянный отказ или исчерпание попыток → `FAILED`.
- Рестарт не восстанавливает текст и не передаёт send другому worker. Неопределённый PENDING после потери владельца сверяется, если это безопасно возможно; иначе UNCERTAIN/сигнал без пересылки. Из одного отсутствия Message SID нельзя заключить, что Twilio ничего не принял.
- При сбое дочернего SMS BOOKING остаётся `HANDLED`, ошибка не разрешает отдельный Relay/Calendar. Если SMS не было начато и исход точно известен, допустим технический `NOT_SENT`; это не обещание автоматического восстановления отправки.

Каждый SMS send имеет identity `(operation_id, owner_token, owner_version, dispatch_attempt)`. Первая авторизация и каждый разрешённый retry атомарно увеличивают owner_version; outcome применяется только к той же текущей версии/попытке с PENDING и живым сроком. Retry CAS требует результата **именно предшествующей попытки** REJECTED_TRANSIENT_NO_ACCEPT в памяти исходного владельца, прежние version/attempt, lifecycle CONFIGURED и attempt<3; checker/рестарт/сторонний tool call не реконструируют это право из строки. Перед retry не фиксировать логическую FAILED: пока workflow имеет право продолжить, она PENDING. При неизвестном исходе/checker loss переход UNCERTAIN отзывает последующие retry CAS, но не отменяет уже авторизованный send.

Повтор/задержавшийся result старой попытки не регрессирует новую попытку, COMPLETED или доказанную FAILED и не освобождает первичную возможность. Если adapter сообщил несовместимые терминальные факты одной попытки, это отдельный безопасный разбор, не слепая отправка/переписывание успеха. Twilio delivery/undelivered callback после принятия не является REJECTED_NO_ACCEPT, не вызывает retry и не меняет COMPLETED в FAILED. Для BOOKING сохраняется более узкий запрет второго insert R-03, SMS retry-правила на него не распространяются.

Поздний достоверный ACCEPTED для UNCERTAIN той же последней попытки не теряется: отдельный координатор сверки может завершить операцию после проверки текущего состояния/срока и доверенной привязки именно этой отправки. Он не применяет старую owner CAS вслепую и не выдаёт новое право send; если привязку восстановить нельзя, UNKNOWN сохраняется. Старый REJECTED_TRANSIENT сам по себе не разрешает retry после UNCERTAIN. После удаления операции никакой callback не создаёт её заново.

## 8. Очистка и replay

Очистка использует tenant-lock и сроки в каждом запросе, а не рассчитывает только на периодический worker:

1. Для истёкшей незавершённой активности сначала перевести свой call gate в минимальный `RECOVERY_REQUIRED`, убрать call ID/lease, увеличить версию. Для истёкшего `usage_state = PENDING` установить `pilot_usage.usage_recovery_required = true`, без прибавления оценочных минут.
2. Удалить связанные `booking_recovery_checks`; для незавершённого BOOKING сохранить минимальный booking `RECOVERY_REQUIRED` согласно D-062 и [контракту R-03](spec-booking-recovery.md#11-истечение-ссылок-и-взаимодействие-с-остальными-состояниями); убрать все ссылки на удаляемые операции/владельцев. Старые операции/сессии не остаются доступными для tools или provider events.
3. Очистить primary reference сессии (в той же транзакции вернуть технический `OPEN` перед удалением, не открывая сессию для запросов), удалить дочерние BOOKING_SMS, затем первичные operations, затем call_sessions. Аудит остаётся до своего expires_at, usage не обнуляется.
4. `call_gates.RECOVERY_REQUIRED` и `usage_recovery_required` не снимаются временем, сменой режима или `admission.paused=false`. Они не содержат удалённых идентификаторов; нельзя восстановить их из аудита/логов. Штатного слепого reset или endpoint возврата минут нет. Без доказанного безопасного разбора новые допуски fail-closed (D-056/D-079).
5. Позднее событие для отсутствующей/истёкшей сессии не создаёт её заново, не увеличивает usage и не воскрешает аудит. Это безопасный код отказа/сигнал, не новая операция. Только `admitCall` может создать новый call_id после проверки свежести источника; общий webhook-handler не делает upsert с новым семидневным окном.

FK/UNIQUE не дают абсолютной защиты от replay после удаления dedup-ключа; нужны проверенные возраст/идентичность события и server-side подтверждение Twilio. Это остаётся барьером V-02/V-06 перед живым режимом.

Окончательное стирание OFFBOARDING по [R-04](spec-tenant-lifecycle.md#6-оффбординг-и-стирание) после очистки операционных ссылок удаляет также usage и gates, оставляя чистый UUID-якорь до expiry аудита. Это не исключение, позволяющее сбросить gate/баланс для продолжения работы: конфигурацию этого UUID нельзя восстановить, поздние события не воссоздают строки. До окончательного вывода все запреты и сроки этого контракта действуют без изменений.

## 9. Проверяемые сценарии локального контракта

| ID | Проверка | Ожидается |
| --- | --- | --- |
| S-01 | Два допуска одного tenant из двух процессов | Один ADMITTED/BUSY; второй отказ. Разные tenant независимы |
| S-02 | Usage 39, допущен AI на 180 секунд | Один учёт 3 минуты, итог 42, следующий старт запрещён, текущий не обрывается по балансу |
| S-03 | Два одинаковых final event, включая одновременные | Агрегат увеличен один раз; SETTLED не возвращается в PENDING |
| S-04 | End известен, AI-время неизвестно, затем проверенное время | Сначала ENDED/PENDING и USAGE_UNRESOLVED, затем однократный SETTLED; нет подстановки 0 |
| S-05 | Конец/длительность не восстановлены за 7 дней | Ссылки/сессия удалены, минимальные флаги запрета остались; late replay не запускает учёт заново |
| S-06 | Два BOOKING, BOOKING против Relay, два Relay одновременно | Один первичный PENDING/UNCERTAIN/COMPLETED; loser без внешнего вызова |
| S-07 | Подтверждённый отказ первого слота, затем другой | Несколько FAILED допускаются, успешная первичная операция одна; тот же ключ не отправляется заново |
| S-08 | Создан BOOKING, затем дочерний SMS отказал/timeout | HANDLED/BOOKING_CREATED сохраняются, новая первичная операция запрещена |
| S-09 | Неполный запрос, затем полный | Нет первой операции/gate, полный запрос может занять возможность; отсутствующие значения не сохраняются |
| S-10 | Чужой tenant/call/родитель или второй BOOKING_SMS | Composite FK/unique отвергают строку; другой BOOKING_SMS не создаётся |
| S-11 | Приём старого connected после final; конец в гонке с новым tool call | Final не откатывается; нет нового обращения после ENDED; ранее начатая операция сохраняет безопасную фиксацию |
| S-12 | Истёкший lease, старый worker и задержанный insert/`404` | Нет автоматического освобождения/повтора; внешние гарантии и разрешение — R-03 |

Проверка SQL-фрагмента и пошаговой модели не заменяет интеграционные тесты S-01–S-12/A-01–A-35 с двумя backend-процессами и внешним mock. Полная миграция, исходники backend и реальные запросы провайдерам этим документом не создаются.

## 10. Результат проверки SQL-фрагмента

28.11.2026 SQL-блок этого документа извлечён без изменения и выполнен в новом временном локальном PostgreSQL **16.15** (`/usr/lib/postgresql/16/bin`). Сервер запускался только на отдельном Unix socket в случайном каталоге `/tmp/opencode/gloso-state-review-*`, без TCP; использовалась пустая БД и фиктивные UUID/FK-якоря. `DATABASE_URL` не использовался. После проверки сервер штатно остановлен, временный кластер удалён. Runtime/пакеты приложения не устанавливались.

Пройдены **30 SQL-проверок**:

- один незавершённый AI на tenant; независимые tenant; уникальность admission identity;
- запрет подстановки 0 при PENDING, запрет SETTLED у активного/неподтверждённого AI; различие доказанного no-AI и CONNECTED с 0 секундами; часовая точность меток;
- запрет двух BOOKING, двух Relay и BOOKING против Relay; успешная/неизвестная первичная операция запрещает новую; FAILED разрешает другую попытку, но не повтор того же ключа;
- один BOOKING_SMS на BOOKING; Relay/чужой tenant/NULL parent kind не проходят как родитель;
- срок операции совпадает с окном сессии; primary reference не может указывать на чужую сессию; recovery gate не сохраняет call ID;
- отрицательный usage запрещён, итог 42 при лимите 40 разрешён; ENDED/PENDING обнаруживается отдельно от активности;
- атомарный `UPDATE ... WHERE usage_state = 'PENDING' RETURNING` плюс увеличение агрегата при двукратном выполнении увеличивает расход с 39 до 42, не до 45;
- удаление операционных строк с предварительным сохранением минимальных флагов запрета не восстанавливает ссылки и не обнуляет usage.

Каждый сценарий выполнялся в отдельной откатываемой SQL-транзакции. Негативные проверки проверяли SQLSTATE `23505` (UNIQUE), `23503` (FK), `23514` (CHECK), а не только факт HTTP-ошибки. Это проверка схемы/SQL-паттерна, **не** доказательство выполнения всего application-протокола, реальной конкурентности двух backend или поведения внешнего API. Эти сценарии должны стать повторяемыми тестами при реализации.
