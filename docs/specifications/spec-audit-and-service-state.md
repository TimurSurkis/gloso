# Шифрованный аудит и служебное состояние

Дата: 28 ноября 2026 г. Статус: **инженерный контракт R-06 v0.1 для локального ядра**, не реализация. Основания: D-006, D-031–D-032, D-039–D-043, D-055, D-062, D-072–D-073, D-075, D-078–D-080. Вместе с [R-01/R-02](spec-call-operation-state.md), [R-03](spec-booking-recovery.md), [R-04](spec-tenant-lifecycle.md) и [R-05](spec-http-api.md). Праздники вынесены в [отдельный контракт](spec-polish-holidays.md).

Документ задаёт разрешённые поля и локальные алгоритмы. Он не доказывает физическое удаление из Neon/PITR, exactly-once Telegram, подлинность события Twilio или независимую доказательную силу аудита. Backend-код, миграции, юридические HTML и промпты здесь не создаются.

Реализация 29.11.2026 вынесена в [backend](../../backend/README.md): проверены узкие
AuditCodec/key snapshot/budget/startup/expiry primitives и внутренние атомарные
call/usage/audit repositories с revision-CAS. Это **не весь контракт**:
provider evidence verification/admission, атомарные operation workflows,
самостоятельный persisted rewrap и Telegram
ещё не реализованы; lifecycle entry point не зарегистрирован в HTTP.

Продолжение 30.11.2026: authenticated Admin reader подключён в локальном opt-in
режиме с UUID keyset/scoped HMAC cursor, свежим DB time после locks, проверкой
всех выбранных live ciphertext и повторным expiry-filter. Ни encryption metadata,
ни call linkage в HTTP не выходят; ошибка целостности даёт 503 без частичной страницы.

## 1. Запись аудита и однонаправленная связь

Аудит появляется **только при проверенном факте AI CONNECTED**, включая доказанные 0 секунд. ADMITTED/REJECTED и доказанный NOT_CONNECTED не создают аудит. Пропущенное connected-событие может быть заменено авторитетным финальным свидетельством именно AI-участка Twilio. Нет аудита по таймеру/полной длительности телефонного звонка.

При первом подтверждении в одной транзакции создаются случайный UUIDv4 аудита, encrypted row и связь из call_sessions. Новое поле `audit_state` имеет значения:

- `NONE`: подтверждённый AI ещё не фиксировался, audit_id=null;
- `LINKED`: audit_id указывает на свой аудит, принадлежность защищена composite FK/UNIQUE;
- `DETACHED`: связь утрачена/удалена либо первая достоверная информация пришла уже вне разрешённого audit window; audit_id=null, **повторное создание запрещено**.

`CONNECTED` требует LINKED либо DETACHED. Ссылки только из call_sessions, никогда из audit_logs в call/operation/event. При удалении сессии исчезает вся цепочка; audit_id не переносится в alert/admin запись, метрику, маркер Calendar, логи или внешние provider metadata. Audit UUID случайный, не UUIDv7/ULID с временем. UNIQUE запрещает две сессии с одним audit_id.

Если NONE впервые получает достоверный AI-start/end в исходном семидневном окне, первая вставка допустима лишь при будущем рассчитанном expiry. Это **не восстановление удалённого аудита**. LINKED с отсутствующим аудитом не использует INSERT/UPSERT: нарушение целостности — безопасный отказ/разбор. DETACHED никогда не возвращается в NONE/LINKED. Позднее событие отсутствующей/истёкшей сессии не создаёт ни сессию, ни аудит.

## 2. Формат AES-GCM и AAD

В открытых колонках только `audit_id`, `tenant_id`, `hour_start`, `expires_at`, `format_version`, `key_id`, `revision`, `nonce`, `ciphertext`, `auth_tag`. Нет outcome/минут в открытом SQL, точных created_at/updated_at, call/provider/service/operation IDs, причины Relay или сообщения об ошибке.

- `hour_start = floorToUtcHour(verified_ai_end)`; пока end неизвестен — verified AI-start hour. `expires_at = hour_start + 720 hours`, не местные календарные 30 дней. Никакой точной минуты в сроке, AAD, key ID или дополнительных колонках.
- AES-256-GCM: отдельный случайный 32-byte ключ, 12-byte CSPRNG nonce на **каждое** шифрование, 16-byte tag. Нет derivation из телефона/tenant/пароля и нет CBC/самописного шифра. `format_version=1`, revision начинается с 0; key_id — несекретный ASCII profile ID, не дата звонка.
- Plaintext — **ровно 6 байт**: byte 0 = 1 (payload version), bytes 1..4 = signed int32 big-endian charged_minutes (-1=null, иначе 0..2147483647), byte 5 = outcome (0=null, 1=BOOKING_CREATED, 2=RELAY_SENT, 3=ERROR). Другие значения/длина запрещены. Фиксированная длина не раскрывает null/успех длиной ciphertext; свободного JSON/PII даже зашифрованными нет.
- AAD — UTF-8 compact JSON array в точном порядке `["gloso:audit:v1",audit_id,tenant_id,hour_start,expires_at,format_version,key_id,revision]`. UUID строчные, UTC timestamps строго `YYYY-MM-DDTHH:00:00Z`, version — integer 1, revision — **decimal string bigint**. JSON без пробелов/необязательного escaping ASCII. AAD пересобирается из колонок, не берётся из присланного клиентом blob.
- Сначала ограничение размеров/формата, затем выбор allowlisted key, GCM authentication, затем строгий decode 6 байт. Не выдавать plaintext до успешного final/tag verify. Wrong key/tag/AAD/неизвестный формат → фиксированный `AUDIT_UNVERIFIABLE`, без crypto exception/буфера/ключа в логах/API. Admin API получает 503 DEPENDENCY_UNAVAILABLE без частичной страницы.

AAD привязывает ciphertext к tenant/UUID/часу/expiry/revision/формату/ключу: перестановка между строками и изменение этих полей не проходят проверку. Это не защита от удаления или согласованного rollback всей строки/БД злоумышленником, не подпись независимой стороны и не доказательство происхождения факта звонка.

Новый nonce генерируется также при исправлении bucket, outcome, минут и re-encryption. UNIQUE(key_id,nonce) — дополнительный предохранитель: при коллизии откатывается транзакция, генерация повторяется ограниченно с новым nonce, не повторяется внешний Calendar/SMS. Для одного ключа — не более 2^24 encryptions, включая переупаковки/откаченные попытки; счётчик reservations ниже обеспечивает межпроцессный верхний предел. UNIQUE и вероятность коллизии сами по себе не заменяют криптографическую политику/аудит.

## 3. SQL аудита

Порядок совместного DDL: R-04 (tenants/config/services) → **первый SQL-блок этого документа** → R-01/R-02 → R-03 → второй SQL-блок ниже. Это проект для явных Drizzle-миграций/изолированного ревью, не стартовая автомиграция.

```sql
CREATE TABLE audit_logs (
  audit_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  hour_start timestamptz NOT NULL CHECK (isfinite(hour_start)),
  expires_at timestamptz NOT NULL CHECK (isfinite(expires_at)),
  format_version smallint NOT NULL CHECK (format_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[a-z][a-z0-9_-]{0,63}$'),
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) = 6),
  auth_tag bytea NOT NULL CHECK (octet_length(auth_tag) = 16),
  UNIQUE (tenant_id, audit_id),
  UNIQUE (key_id, nonce),
  CHECK (hour_start = (date_trunc('hour', hour_start AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')),
  CHECK (expires_at = hour_start + interval '720 hours')
);
CREATE INDEX audit_logs_tenant_page ON audit_logs(tenant_id, audit_id);
CREATE INDEX audit_logs_expiry ON audit_logs(expires_at);

CREATE TABLE audit_key_budgets (
  key_id text PRIMARY KEY CHECK (key_id ~ '^[a-z][a-z0-9_-]{0,63}$'),
  reserved_encryptions bigint NOT NULL DEFAULT 0
    CHECK (reserved_encryptions BETWEEN 0 AND 16777216)
);
```

DB не проверяет GCM/tag или семантику ciphertext; этим занимается узкий AuditCodec. INSERT не принимает arbitrary bytes из HTTP. Repository использует только явную encrypted projection и проверяет сроки; ORM result не сериализуется в HTTP напрямую.

`audit_key_budgets` — несекретная crypto-конфигурация без tenant/call/времени/аудит-ссылок, не журнал обращений. До tenant-транзакций процесс резервирует до 256 encryptions отдельным коротким атомарным `UPDATE ... SET reserved_encryptions=reserved_encryptions+n WHERE reserved_encryptions+n <= 16777216 RETURNING ...`; новый key ID регистрируется только deployment-командой, не автоматическим upsert при отсутствии. Каждое encrypt потребляет один локальный reservation **до** вызова crypto, включая abort/коллизию; unused reservations после crash не возвращаются. Нет операции decrement/reset. Недостаток бюджета → переключение на заранее настроенный новый key, иначе fail-closed. Резервирование завершается commit до tenant-lock, никогда не берёт его внутри, поэтому не инвертирует общий порядок. Счётчик хранится до окончательного уничтожения ключа/старых writer; его сохранение не продлевает аудит. После backup restore нельзя использовать уменьшенный старый бюджет без доказанной внешней сверки/смены write key.

## 4. Атомарные обновления и поздние факты

Координатор под tenant-lock и общим порядком row locks R-01 заново получает время БД **после ожидания locks**. Для чтения/обновления аудита обязательно `expires_at > clock_timestamp()`; `now()` начала долго ожидавшей транзакции недостаточно. Истёкший ciphertext не расшифровывается ради результата, даже если строка физически есть.

Входные моменты конечны, AI-end не раньше AI-start и не позже проверенного текущего времени; невозможные/противоречащие источнику значения не исправляются локальным timer. Доверие относится именно к подтверждённому AI-участку, не просто подписанному произвольному JSON.

1. При CONNECTED создать первый аудит и LINKED атомарно. Для известного end bucket сразу от end; иначе от start. charged_minutes=null до SETTLED; known zero не подменяет unknown.
2. При final/end, usage или завершении операции прочитать неистёкший аудит FOR UPDATE, проверить tag/AAD, вычислить разрешённую проекцию. Изменение выполняется с revision-CAS, увеличением revision на 1, новым nonce и при необходимости текущим write key. Нет wrapping bigint. Реальный no-op не переупаковывается.
3. SETTLED и увеличение pilot_usage, изменение своего call gate, session и неистёкшего аудита — **один commit** R-01. ERROR шифрования/SQL откатывает всё. Ошибка после внешнего эффекта не доказывает отказ: старый BOOKING/Relay остаётся предметом сверки, новый dispatch запрещён. Никаких secret-store/HTTP запросов внутри SQL-транзакции: нужный keyring snapshot загружается заранее; отсутствие нужного ключа → отказ, не пропуск обновления живого аудита.
4. Уже истёкший/DETACHED аудит не препятствует достоверному однократному usage settlement в исходном окне сессии: он не читается и не воссоздаётся. Перед удалением LINKED аудита сессия переводится в DETACHED с audit_id=null в той же транзакции. Ошибка аутентификации **неистёкшего** аудита — не эквивалент expiry и не разрешает обойти атомарность.
5. Поздний verified end меняет временный bucket/expiry только если исходный аудит **ещё жив**, техническая сессия ещё доступна и это не противоречащая финальная информация. Новый expiry строго по D-073, не `now+30d`. Пересечение часа может увеличить исходный временный expiry на час, но не сверх end hour +720h; это единственное предусмотренное уточнение срока, не продление повторами. Если новый расчёт уже истёк — detach+delete вместо update. Поздний результат Calendar/SMS не меняет bucket/expiry.
6. Повтор одинакового final/outcome — no-op, revision не растёт, минуты не прибавляются. Противоречащий SETTLED/финальный end не переписывается автоматически: безопасный сигнал и разбор без возврата минут/второго списания D-075. Автокоррекция часов по непроверенному событию запрещена.

Финальность/дубликат проверяются в пределах сохраняемой проекции R-01: presence, известные UTC-часы и списанные минуты. Различие секунд внутри одной минуты/часа после потери памяти не обнаруживается; hash исходных секунд/времён ради сравнения не добавляется. Непромежуточные verified секунды могут завершить usage при доказанном ENDED без точного end timestamp, тогда audit hour пока остаётся временным от start. Позднее уточнение отсутствовавшего end hour допустимо в исходном техническом окне, изменение уже известного противоречащего часа — не автоматическая коррекция.

Проекция outcome вычисляется из **технических** операций в разрешённом окне: подтверждённый COMPLETED BOOKING → BOOKING_CREATED независимо от child SMS; COMPLETED RELAY_SMS → RELAY_SENT; первичная PENDING/UNCERTAIN → null (даже после более раннего FAILED); иначе при наличии доказанно FAILED первичной операции → ERROR; иначе null. Неполный/невалидный tool input, отказ нового допуска и отсутствие действия не создают ERROR. Новый PENDING после известного отказа временно очищает прежний ERROR, завершённый успех заменяет его. После удаления операций сохранённый разрешённый snapshot аудита не пересчитывается по пустому набору. Если операция завершилась до первого AI-свидетельства, первый аудит использует ту же проекцию.

Admin audit page: scoped keyset R-05, только неистёкшие строки, authenticated decode всех выбранных строк, затем повтор expiry-filter перед формированием ответа; ещё истёкшие исключаются и не возвращаются. Время проверки зафиксировано для данной страницы, TTL не гарантируется после отправки клиенту. Read не продлевает срок/ключ и не создаёт отдельного архива/экспорта. Проблема одной строки не маскируется «пустым аудитом».

## 5. Явное служебное состояние

```sql
ALTER TABLE call_sessions ADD COLUMN audit_state text NOT NULL DEFAULT 'NONE'
  CHECK (audit_state IN ('NONE', 'LINKED', 'DETACHED'));
ALTER TABLE call_sessions ADD CONSTRAINT call_audit_link_shape CHECK (
  (audit_state = 'LINKED' AND audit_id IS NOT NULL)
  OR (audit_state IN ('NONE', 'DETACHED') AND audit_id IS NULL)
);
ALTER TABLE call_sessions ADD CONSTRAINT connected_audit_known CHECK (
  ai_presence <> 'CONNECTED' OR audit_state IN ('LINKED', 'DETACHED')
);
CREATE UNIQUE INDEX one_session_per_audit ON call_sessions(tenant_id, audit_id)
  WHERE audit_id IS NOT NULL;

ALTER TABLE pilot_usage ADD COLUMN expiry_alert_recorded boolean NOT NULL DEFAULT false;
ALTER TABLE pilot_usage ADD COLUMN minutes_alert_recorded boolean NOT NULL DEFAULT false;
ALTER TABLE call_sessions ADD COLUMN lifecycle_alert_recorded boolean NOT NULL DEFAULT false;
ALTER TABLE call_sessions ADD COLUMN usage_alert_recorded boolean NOT NULL DEFAULT false;
ALTER TABLE operations ADD COLUMN sms_alert_recorded boolean NOT NULL DEFAULT false;
ALTER TABLE booking_gates ADD COLUMN recovery_alert_recorded boolean NOT NULL DEFAULT false;
ALTER TABLE booking_gates ADD CONSTRAINT idle_recovery_alert_clear CHECK (
  state <> 'IDLE' OR NOT recovery_alert_recorded
);

CREATE TABLE admin_actions (
  action_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  actor text NOT NULL CHECK (actor IN ('ADMIN', 'OPERATOR')),
  action text NOT NULL CHECK (action IN ('TENANT_CREATED', 'CONFIG_CHANGED',
    'SERVICES_REPLACED', 'SCHEDULE_REPLACED', 'PILOT_ACTIVATED',
    'ADMISSION_PAUSED', 'ADMISSION_RESUMED', 'OFFBOARDING_STARTED', 'RECOVERY_RESOLVED')),
  occurred_at timestamptz NOT NULL CHECK (isfinite(occurred_at)),
  expires_at timestamptz NOT NULL,
  CHECK (expires_at = occurred_at + interval '168 hours')
);
CREATE INDEX admin_actions_expiry ON admin_actions(expires_at);

CREATE TABLE tenant_create_keys (
  key_digest bytea PRIMARY KEY CHECK (octet_length(key_digest) = 32),
  tenant_id uuid UNIQUE REFERENCES tenants(id) ON DELETE RESTRICT,
  state text NOT NULL CHECK (state IN ('CREATED', 'RETIRED')),
  first_seen_at timestamptz NOT NULL CHECK (isfinite(first_seen_at)),
  expires_at timestamptz NOT NULL,
  CHECK (expires_at = first_seen_at + interval '168 hours'),
  CHECK ((state = 'CREATED' AND tenant_id IS NOT NULL)
    OR (state = 'RETIRED' AND tenant_id IS NULL))
);
CREATE INDEX tenant_create_keys_expiry ON tenant_create_keys(expires_at);

CREATE TABLE technical_alerts (
  alert_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  category text NOT NULL,
  code text NOT NULL,
  requires_review boolean NOT NULL,
  state text NOT NULL DEFAULT 'READY'
    CHECK (state IN ('READY', 'AUTHORIZED', 'ACCEPTED', 'REJECTED', 'UNKNOWN')),
  owner_token uuid,
  first_seen_at timestamptz NOT NULL CHECK (isfinite(first_seen_at)),
  expires_at timestamptz NOT NULL,
  CHECK (first_seen_at < expires_at AND expires_at <= first_seen_at + interval '168 hours'),
  CHECK ((state = 'READY' AND owner_token IS NULL)
    OR (state <> 'READY' AND owner_token IS NOT NULL)),
  CHECK ((category = 'PILOT_EXPIRED' AND code = 'PILOT_ENDED' AND NOT requires_review)
    OR (category = 'PILOT_MINUTES_EXHAUSTED' AND code = 'MINUTES_EXHAUSTED' AND NOT requires_review)
    OR (category = 'SMS_FAILURE' AND code IN ('SMS_REJECTED', 'SMS_OUTCOME_UNKNOWN', 'SMS_NOT_SENT') AND requires_review)
    OR (category = 'CALENDAR_RECOVERY_REQUIRED' AND code = 'CALENDAR_OUTCOME_UNKNOWN' AND requires_review)
    OR (category = 'AI_RECOVERY_REQUIRED' AND code = 'AI_END_UNCONFIRMED' AND requires_review)
    OR (category = 'USAGE_UNRESOLVED' AND code IN ('AI_DURATION_UNKNOWN', 'AI_FINAL_CONFLICT') AND requires_review))
);
CREATE INDEX technical_alerts_ready ON technical_alerts(tenant_id, alert_id) WHERE state = 'READY';
CREATE INDEX technical_alerts_expiry ON technical_alerts(expires_at);
```

Эти ALTER рассчитаны на пустое локальное ядро, не на автоматический backfill существующих строк. Будущая миграция живых данных потребует отдельной процедуры; нельзя присвоить NONE имеющимся LINKED/CONNECTED и обойти инварианты.

`admin_actions` — только успешно committed **изменения**, в транзакции изменения; no-op/replay/ALREADY_ACTIVATED и ошибочные/неаутентифицированные запросы не добавляют историю. Нет body/diff/config hash, token fingerprint/IP/user-agent, call/operation/audit ID, check evidence/outcome или точного времени звонка. Recovery пишет только факт административного resolve, не содержание визита/новый outcome аудита. ADMIN — единая настроенная identity, не персональная атрибуция владельца общего токена; OPERATOR — trusted local offboarding command. Автоматическая сверка не выдаётся за административное действие. Читать могут только внутренние эксплуатационные use cases по allowlist и `expires_at > clock_timestamp()`; нового публичного endpoint нет. Все строки tenant удаляются при окончательном стирании конфигурации, даже если их собственный TTL ещё не истёк.

### Ключ POST создания

Форма/свежесть заголовка — R-05. Digest точно `SHA256(UTF8("admin:create-tenant:v1:" + canonicalHeader))`, без секрета/тела/его хеша; timestamp без leading zeros, UUIDv4 строчный. Сначала auth/schema/refinements, lookup unexpired key; replay возвращает только исходный UUID и не запускает проверку новых ресурсов/изменение старого tenant. Для отсутствующего ключа — проверка свежести и read-only verifier вне SQL.

Commit создания: сгенерировать новый UUID, взять **его** tenant advisory lock, создать draft tenants/config/default rows, admin action, затем INSERT CREATED key с UNIQUE digest. `first_seen_at` фиксируется по времени БД в завершающей части этой короткой транзакции; expires_at=+168h. Не держать key lock во время HTTP. UNIQUE loser откатывает **все draft-строки/историю** и в новой read-only транзакции перечитывает победивший неистёкший ключ: CREATE_REPLAY/CONSUMED; при отсутствии заново проверяет свежесть, без бесконечного retry. При прочем отказе привязки после rollback сначала также проверить winner digest: конкурентный повтор одного ключа не превращается в ложный RESOURCE_IN_USE вместо replay. Без winner действуют обычные resource ошибки.

Общий порядок никогда не берёт key-lock перед tenant-lock: существующий replay — только MVCC SELECT без FOR UPDATE/модификации исходного tenant; offboarding/TTL-cleanup ключа — после tenant и остальных его строк. RETIRED без tenant удаляется отдельной короткой транзакцией только по expiry, без получения tenant locks. Ранняя erasure переводит CREATED→RETIRED/tenant_id=null в той же транзакции, сохраняя исходные first_seen_at/expires_at; replay tombstone → CONSUMED. Прочитанный до erasure CREATE_REPLAY — историческая идентичность операции, не гарантия наличия текущей конфигурации. Старый неизменный ключ после удаления не пройдёт 300-секундную свежесть; изменённый timestamp — уже **другой** административный ключ, не скрытая дедупликация организации.

## 6. Логические сигналы и Telegram

Флаг `*_alert_recorded` и INSERT alert выполняются **атомарно** с обнаружением причины; recorded означает «один логический сигнал создан», не «Telegram доставил». Окончание срока и исчерпание минут — независимые монотонные признаки, могут дать два разных сигнала; resume/режим/restart их не сбрасывает. expiry обнаруживается под lock при admission либо scan (default каждые 60 секунд), minutes — при settlement/scan, только после реальной activation. Не выдавать техническую недоступность за эти переходы. После удаления alert через семь дней persistent pilot-флаг остаётся до erasure usage, иначе поздний звонок породил бы повтор сигнала.

Источники: SMS — один флаг на SMS operation при окончательном отказе/UNKNOWN/NOT_SENT; AI_END_UNCONFIRMED — lifecycle-флаг сессии после metadata-only сверки без доказанного конца; неизвестные/противоречащие минуты — usage-флаг той же сессии; Calendar — один recovery-флаг на эпизод booking gate. Он false в IDLE, устанавливается при первой неразрешённой RECOVERY_REQUIRED, сохраняется при удалении ссылок и переключении режима, сбрасывается только при доказанном выходе в IDLE. Новый эпизод может дать новый сигнал. Флаги session/operation не переживают их исходный TTL. Строки сигналов от сессии/операции имеют expiry **не позднее исходного срока сессии**, даже при создании на седьмой день. Ни FK, ни отдельного сохранённого call/operation ID в alert нет.

При переходе к минимальным recovery-флагам не создаётся новый call-linked сигнал с новым окном. Разрешённый R-03 код RECOVERY_REFERENCES_EXPIRED можно получить через защищённый recovery API; отправка дополнительной Telegram-истории на истечении не требуется. Если первичное уведомление ранее невозможно было записать из-за отката, его отсутствие — задача независимого мониторинга, не причина бессрочно удерживать источник/восстанавливать удалённые ссылки. Для событий вообще без доступного доверенного tenant/сессии — только агрегированная метрика безопасного отказа, не новая per-call строка.

Telegram payload — **ровно** `{tenant_id,category,code,requires_review}` из таблицы; нет alert ID, provider/call/operation/audit ID, имён, контактов, времён, минут, ссылок с credentials, свободных строк/stack trace. Renderer фиксированный, без пользовательского Markdown/URL. Получатель и bot token только в secret store; ответ Telegram (включая message_id/chat/text), токен в URL и raw HTTP error не сохраняются/не логируются.

Отправка ограничена: **один физический send на логический alert**, без автоматического retry даже REJECTED в v0.1. Worker под tenant-lock делает READY→AUTHORIZED с новым owner_token и живым сроком, commit, затем send вне транзакции; SDK retries/redirect/replay выключены. Результат ACCEPTED/REJECTED/UNKNOWN фиксируется CAS только того же token и живого alert. После crash/timeout AUTHORIZED не передаётся другому worker для send: консервативно UNKNOWN, исходный worker всё ещё мог отправить. Старый процесс после паузы не получает нового права; проверка expiry перед send обязательна, но не является внешним fencing. Уже авторизованный запрос может завершиться после expiry/erasure, его поздний callback не создаёт строку заново.

В локальной реализации отправитель удерживает advisory lock алерта в одном сеансе PostgreSQL от авторизации до фиксации результата, без открытой транзакции во время HTTP. Стартовый и периодический скан пропускают алерт, пока lock занят. Свободный lock позволяет под tenant-lock перевести живой AUTHORIZED в UNKNOWN с исходными token и сроком. Потеря сеанса БД не доказывает, что запрос Telegram не выполнился; этот механизм не разрешает повторную отправку. Он требует подключения, сохраняющего серверный сеанс между транзакциями.

Один логический сигнал не равен гарантированному одному Telegram-сообщению при любых сетевых/провайдерских отказах; не обещаются доставка, восстановление или сообщения после недели простоя. READY можно выбрать другим процессом только до авторизации, без внешнего запроса внутри transaction. В v0.1 используется **локальный** limiter 10 send/minute/process + 1 на tenant/process/minute, bounded map только до expiry alert; это не межпроцессный лимит, глобальные Telegram/ingress limits проверяются V-07. Отложенный READY проверяет срок; при rate limit не авторизуется. Считать first_seen_at временем отправки нельзя: старый READY мог быть авторизован значительно позже. Эти limits — защита нагрузки, не дедупликация и не новое хранилище звонков.

Сбой Telegram не откатывает BOOKING/usage и не порождает рекурсивный Telegram-alert. Фиксация **намерения логического сигнала** в БД — часть исходной транзакции; её SQL-ошибка откатывает исходную транзакцию. Отдельный мониторинг observes aggregate count READY/UNKNOWN/REJECTED и недоступность процесса; его наличие/политика ещё проверяются перед пилотом.

## 7. Порядок locks, очистка и ротация

Полный порядок после tenant advisory xact lock: tenants → tenant_config → services (UUID) → pilot_usage → call_gates → call_sessions (UUID) → booking_gates → operations (UUID) → booking_recovery_checks → audit_logs (UUID) → admin_actions (UUID) → technical_alerts (UUID) → tenant_create_keys. Не брать строку работы FOR UPDATE/SKIP LOCKED **до** tenant-lock. Candidate scan читает только разрешённые ID; после lock — повтор условий по свежему DB time. Tenant batches обрабатываются по UUID **отдельными транзакциями**, не удерживают произвольный набор tenant locks. Нет HTTP/secret-provider network внутри transaction.

Очистка при старте/периодически (локальный default scan 60 секунд, batch до 100 tenant) включает:

1. R-01/R-03 expired sessions/operations: минимальные recovery/usage flags, удалить evidence/primary links/child/primary/session. Новые алерты не продлевают исходное окно.
2. Просроченный audit: очистить входящие session links с DETACHED, удалить аудит **без расшифровки**; live строки не удаляются ради исправления проблем ключа. Сам audit/tenant FK не CASCADE.
3. Удалить expired admin/alerts/create keys без продления. Pilot/recovery recorded-флаги не сбрасывать при этой очистке.
4. На final offboarding, после допустимой очистки операций: удалить admin_actions/technical_alerts tenant, retire ещё живой create key, удалить expired key, затем config/services/usage/gates по R-04. Живой audit остаётся. Пустой UUID-anchor удалить лишь после удаления последнего expired audit/всех FK, не при наличии живого аудита.

Каждое чтение/действие фильтрует срок независимо от worker. Readiness false до startup cleanup и DB/schema/key configuration checks. Ошибки DB/ключей/cleanup дают безопасные коды без raw SQL/crypto exception; не объявлять ядро готовым при невозможности обеспечить допуск. SQL DELETE/периодический worker не доказывают физический максимум хранения при простое/backup.

Ключевые семейства **независимы**: audit encryption, admission/operation HMAC, slot, relay, cursor, Admin/mock/provider credentials. Случайные 32-byte секреты AES/HMAC генерируются CSPRNG и хранятся только в secret store; kid неизменяемо обозначает одну и ту же key material, не переиспользуется. Keyring snapshot загружается до транзакций, активный writer ровно один на deployment generation; все процессы сначала получают новые verification/decryption keys, затем переключается writer. Rolling deploy со старым writer учитывает его возможность создавать строки; нельзя удалить ключ по одному переключению env.

- Audit: старый ключ read-only до удаления всех живых строк под ним **либо** их authenticated re-encryption на новый ключ. Rewrap под общими locks/CAS меняет только key/nonce/tag/ciphertext/revision, не hour/expiry/outcome/минуты. Не расшифровывать expired для миграции. Отсутствующий key не заменяется свежим/нулевым результатом. Ключ удаляется после доказанной остановки старых writer и отсутствия живых ссылок; snapshot/backup policy проверяется отдельно, shared key нельзя удалить ради одной мастерской, повреждая живой аудит других.
- Idempotency HMAC: admission lookup пробует все ещё допустимые поколения verification keys (ограниченное deployment keyring), прежде чем создавать новый допуск; найденная сессия продолжает **свой** idempotency_key_id для всех operation keys. После прекращения старого writer ключ остаётся минимум до максимального исходного expires_at сессий этого поколения. Нет создания нового key/допуска при неизвестном старом секрете. MAC bytes: domain-separated canonical ASCII JSON arrays `['gloso:admission:v1',profile,providerIncomingIdentity]`, `['gloso:booking:v1',tenant_id,call_id,service_id,start_utc,end_utc]`, `['gloso:relay-operation:v1',tenant_id,call_id]`, `['gloso:booking-sms:v1',tenant_id,parent_operation_id]` (wire — JSON с двойными кавычками, компактный); UTC millisecond instants строго `...ss.SSSZ` для stable identity. Профиль/principal не переименовывается в середине окна; providerIncomingIdentity — только проверенный технический ID, не телефон.
- Slot/relay verification keys хранятся до исходного call expiry всех выпущенных под ними токенов, даже после token TTL, для безопасного replay R-05. Cursor keys — до максимального cursor expiry (≤15 минут) после последнего issuance. Issuer не выпускает ссылку без известной конечной границы; ротация не меняет stable operation key. Удаление ключа/компрометация → fail-closed/операционный разбор, не новая попытка с другим key.

Backup restore выполняется offline до readiness: current-time expiry cleanup, gates/usage invariants, актуальные keyrings, удаление expired/erased данных согласно проверенной политике. Восстановленная копия может содержать READY до уже совершённого Telegram send и PENDING до внешнего Calendar эффекта. Поэтому обычный restore **не разрешает replay dispatch**, автоматическую отправку восстановленных READY или повтор settlement по старой БД без внешней сверки; восстановленные сигналы консервативно подавляются/UNKNOWN, новые допуска/мутации закрыты до проверенного operational recovery. Резервная копия не является источником восстановления удалённых call/audit связей. Доказуемые tombstones вне срока, глобальный journal/PITR и внешний fencing здесь не выдумываются: конкретный disaster recovery остаётся V-06/V-07 и барьером production.

Локальный примитив подавления восстановленных сигналов согласован с CHECK owner_token: восстановленные READY **удаляются**, без send и без сброса recorded-флагов; уже AUTHORIZED переводятся в UNKNOWN с прежним непустым token. Нельзя выполнить READY→UNKNOWN с null token либо придумать фиктивную новую авторизацию ради прохождения constraint. Этот примитив не является всей disaster-recovery процедурой и сам по себе не открывает readiness/Calendar/usage.

## 8. Сценарии приёмки контракта

| ID | Проверка | Ожидается |
| --- | --- | --- |
| U-01 | ADMITTED/NOT_CONNECTED/CONNECTED zero и final раньше connected | Только verified AI создаёт один audit, zero отличается от null |
| U-02 | Часы UTC/DST, end через час, поздняя доставка | Bucket по исходному end, expiry ровно +720h; исправление только живой временной строки |
| U-03 | Key/tag/nonce/AAD/tenant/UUID/hour/expiry/revision подменены | Authenticated decode отказывает без plaintext/сырых ошибок |
| U-04 | Usage final одновременно/ошибка шифрования до commit | Одно списание, атомарный rollback, нет нового dispatch |
| U-05 | FAILED→PENDING/UNKNOWN→success; BOOKING child SMS failed | Только три outcome/null, успех BOOKING не регрессирует |
| U-06 | Expired audit, detach, late final, удаление call после 7d | Нет resurrection/обратной связи, usage только в исходном окне |
| U-07 | Rotation/rewrap/старый admission key/старый slot token | Одна identity; прежние expiry/минуты неизменны |
| U-08 | Create-key race/erasure/rollback/UNIQUE loser | Один tenant, нет draft-сирот, RETIRED без tenant, прежний expiry |
| U-09 | Два процесса обнаружили конец пилота/минут, затем TTL alert | По одному логическому сигналу на независимый переход, flags не сброшены |
| U-10 | Telegram crash до/после authorization, timeout, late worker | Нет передачи права второго send, UNKNOWN не означает доставку |
| U-11 | Offboarding/cleanup одновременно с audit read/settlement | Фиксированный lock order, early erasure служебных tenant-связей, audit без CASCADE |
| U-12 | Restore с устаревшим состоянием внешнего эффекта | Нет auto replay/AI до проверенной сверки; физическая ретенция не объявлена выполненной |

Это план application/integration/operations тестов, не пройденная A-/V-приёмка. Документарные SQL/crypto fixtures проверяются отдельно; полный сквозной пересмотр R-01–R-06 обязателен перед завершением этапа 0.

## 9. Документарная проверка R-06

28.11.2026 оба SQL-блока этого документа и исходные блоки R-04/R-01/R-02/R-03 извлечены из Markdown без изменения и выполнены совместно в отдельном временном **PostgreSQL 16.15**. Только новый случайный каталог `/tmp/opencode/gloso-audit-review-*`, Unix socket без TCP, фиктивные UUID/bytes; переменные PG*/DATABASE_URL удалены из окружения инструмента. Сервер штатно остановлен, созданный временный кластер удалён. Рабочая БД не использовалась.

Пройдены **41 SQL-фикстура**, **41 криптографическая фикстура**, **83 проверки праздников**, **19 проверок ограниченных моделей**. SQL проверяет ограничения формы/принадлежности/UNIQUE, hourly expiry, audit link/detach, revision CAS, admin/create/alert TTL, alert whitelist/одноразовую CAS и cap crypto-budget; негативные cases сверяют SQLSTATE 23514/23503/23505. Два отдельных SQL-клиента конкурируют за один digest: один commit, draft проигравшего откатывается; отдельно ошибка SQL после прибавления usage откатывает всю транзакцию. Это не два процесса backend и не полный Express/application coordinator.

Crypto-проверка использует установленный Python cryptography **41.0.7** AESGCM: все сочетания null/0/1/2/int32-max минут с тремя outcome/null; строгий 6-byte decode, 16-byte tag, изменение ciphertext/tag/key/nonce и всех AAD-компонентов, rewrap с сохранением payload/expiry. Отдельный known-answer AES-256-GCM vector (zero key/96-bit zero IV, empty AAD/message → tag `530f8afbc74536b9a963b4f1c4cb738b`) проходит. Тестовые ключи случайны только в памяти; bytes SQL-фикстур не объявляются настоящим encrypted audit. Это не проверка будущего Node crypto codec/secret store и не криптографический аудит реализации.

Праздники: четыре года/56 именованных дат, Gregorian computus сравнивается с независимым алгоритмом установленного dateutil; проверены moving dates/weekday, fixed/обычные даты, 24 декабря, неверные даты/leap day, UNKNOWN вне окна, Warsaw/UTC boundary и приоритет exception/policy/weekly. Первичный правовой источник и границы будущих изменений — [отдельный контракт](spec-polish-holidays.md), не утверждение, что формула предсказывает новые законы.

Временный инструмент — `/tmp/opencode/gloso-audit-review.py`, не тестовый комплект репозитория. Сценарии U-01–U-12, A-/V-приёмка, Node/Drizzle реализация и production disaster recovery/физическая ретенция остаются непроверенными. R-06 подготовлен на инженерно-документарном уровне; общий этап 0 не закрывается без отдельного сквозного ревью.

Сквозное проектное ревью выполнено **29.11.2026**: [исправления C-01–C-07 и граница готовности](../trackers/track-backend-cross-review.md). Уточнения coarse final comparison и restore suppression включены в текущий текст; исходные счётчики R-06 выше сохранены как история, приёмка работающего приложения по-прежнему не выполнялась.
