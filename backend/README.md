# Локальный каркас backend Gloso

Статус на **30.11.2026**: toolchain, config/health, Drizzle-схема **14 таблиц**,
первая явная миграция, startup DB/schema/key checks, AuditCodec/crypto budget,
периодическая очистка, внутренняя атомарная фиксация AI lifecycle/расхода/аудита
и внутренние создание tenant/активация/пауза пилота с изолированными тестами.
**Не работающий AI-пилот/Calendar/Relay и не production.**
Для ручной проверки доступны девять opt-in Admin операций: create/read/PATCH,
services/schedule replacement, activate/pause, operations/audits. [Запуск и curl/Postman](../docs/specifications/spec-local-admin-testing.md).
Контракты — [карта документации](../docs/index-backend.md), задачи —
[план](../docs/trackers/plan-backend-implementation.md).

## Установка и тесты

- Node **22.23.5**, npm **10.9.9**, ESM/strict TypeScript. `.nvmrc` и
  `packageManager` фиксируют среду; `.npmrc` запрещает установку на Node 24.
- Integration: PostgreSQL **16** binaries `initdb`, `postgres`, `pg_isready`,
  запуск обычным пользователем, не root. Проверено на **16.15**.
- [toolchain.lock.json](toolchain.lock.json): SHA-256 официального Node Linux x64
  archive и OCI index digests Node/PostgreSQL. Проверены registry metadata и
  checksum архива; контейнерные образы **не запускались**.

Из `backend/`:

```bash
nvm use
npm ci --ignore-scripts
npm run check
npm run test:integration
npm audit
```

`check` = typecheck + build + unit/HTTP/architecture tests. Integration отделена
явно; нет молчаливого skip при отсутствии PostgreSQL. При другом пути:

```bash
GLOSO_TEST_PG_BIN=/usr/lib/postgresql/16/bin npm run test:integration
```

`GLOSO_TEST_TMPDIR` — родительский каталог **новых** test clusters (по умолчанию
системный temporary directory, в текущем окружении использован `/tmp/opencode`).
Тесты всегда создают случайный private cluster/database на Unix socket без TCP,
не используют рабочий DATABASE_URL/PG*-адрес подключения и удаляют **только свой**
кластер после остановки, в том числе при ошибке теста. Миграции приложения
тестируются только внутри этих новых временных БД.

## Локальная проверка польского голосового цикла

`npm run voice:probe` прогоняет встроенные синтетические реплики через телефонное
аудио G.711 μ-law 8 кГц, `whisper.cpp` (`base` и `small`), локальный
`llama-server` и Piper. Это отдельный скрипт без базы данных, Twilio, Calendar,
SMS и Mistral. Скрипт не принимает пользовательские записи, не выводит
транскрипции или ответы модели и не записывает аудио в файлы.

Подготовьте `whisper-server` из `whisper.cpp`, обе многоязычные модели
`ggml-base.bin` и `ggml-small.bin`, локальный `llama-server` с моделью GGUF
для диалога, а также Piper с польскими голосами (`.onnx` и соседний `.onnx.json`).
Движки и модели устанавливаются отдельно от npm и репозитория. Запустите
три процесса в отдельных терминалах, подставив свои пути:

```bash
whisper-server --host 127.0.0.1 --port 8178 -m /path/to/ggml-base.bin -l pl -t 6 -bs 1 -bo 1 -nf >/dev/null 2>&1
whisper-server --host 127.0.0.1 --port 8179 -m /path/to/ggml-small.bin -l pl -t 6 -bs 1 -bo 1 -nf >/dev/null 2>&1
llama-server --host 127.0.0.1 --port 8180 -m /path/to/model.gguf -t 6 -c 1024 -np 1 --log-disable >/dev/null 2>&1
```

Для Whisper используется обычный режим приёма WAV в памяти, без `--convert`.
Из `backend/` под Node.js 22:

```bash
VOICE_PIPER_BIN=/path/to/piper \
VOICE_PIPER_FIXTURE_MODEL=/path/to/pl_PL-gosia-medium.onnx \
VOICE_PIPER_REPLY_MODEL=/path/to/pl_PL-darkman-medium.onnx \
npm run voice:probe
```

`controlMatched` проверяет контрольное значение в распознанном тексте для
каждой реплики. `EARLY_ENDPOINT` означает, что пауза внутри реплики сработала
как конец; такой результат не засчитывается. `estimatedAudibleMs` считает
время от заранее отмеченного конца синтетической реплики до готового звука
с учётом начальной тишины. В него входит запуск Piper на каждой реплике.
Это локальная оценка, без воспроизведения в телефонной линии.

### Шаг подтверждения номера через локальный Media Streams

Запустите только сервер Whisper `small` (команда с портом `8179` выше) и
используйте те же два польских голоса Piper. Из `backend/`:

```bash
GLOSO_TEST_LOCAL_CONTACT_SPEECH=1 \
VOICE_PIPER_BIN=/path/to/piper \
VOICE_PIPER_FIXTURE_MODEL=/path/to/pl_PL-gosia-medium.onnx \
VOICE_PIPER_REPLY_MODEL=/path/to/pl_PL-darkman-medium.onnx \
npm run test:integration -- tests/integration/tools-http.integration.test.ts \
  -t 'run Polish contact audio' --disableConsoleIntercept
```

Этот вариант отправляет `Tak`, `Nie` и `Może` кадрами по 20 мс через локальный
WebSocket, проверяет повтор вопроса, переход на DTMF и выбранный номер в
Calendar/Relay. PostgreSQL временный, Calendar и SMS подменены заглушками.
Для `Może` и `Nie` тест считает время от конца синтетической реплики до
получения аудиоответа с поправкой на начальную тишину. Для `Tak` считает
время до подтверждения контакта: отдельной озвучки на этом шаге нет.

С теми же переменными можно проверить голосовой выбор второго слота,
прерывание вопроса, подтверждение после повторного воспроизведения и
озвученный результат записи:

```bash
npm test -- tests/http/twilio-media-streams.test.ts -t 'uses Polish speech'
```

Для этой команды также установите `GLOSO_TEST_LOCAL_CONTACT_SPEECH=1`.
Whisper и Piper работают с реальным синтетическим аудио, а ответы языковой
модели и Calendar заданы в тесте. Проверка не звонит в Twilio.

С теми же настройками можно проверить озвучивание исправленного имени перед
подтверждением Relay. В тесте один звонящий исправляет имя ещё раз и
подтверждает заявку, другой отклоняет её. Ответы языковой модели и SMS заданы
в тесте.

```bash
GLOSO_TEST_LOCAL_CONTACT_SPEECH=1 \
npm test -- tests/http/twilio-media-streams.test.ts -t 'uses Polish audio to review a corrected name'
```

### Локальная CPU-проба польских имён со словарём

Подготовьте [польскую модель Vosk `small-pl-0.22`](https://alphacephei.com/vosk/models),
установите `vosk==0.3.45` в отдельное окружение Python и задайте те же три
переменные `VOICE_PIPER_*` с двумя разными польскими голосами. Из `backend/`:

```bash
set -o pipefail
node --import tsx scripts/polish-name-audio-probe.ts |
  python scripts/polish-name-vosk-probe.py /path/to/vosk-model-small-pl-0.22
```

Словарь — 100 наиболее частых однословных имён из каждой из двух таблиц
[публичной статистики PESEL](https://dane.gov.pl/pl/dataset/1667,lista-imion-wystepujacych-w-rejestrze-pesel)
от 20.01.2026 (ресурсы [1159669](https://api.dane.gov.pl/1.4/resources/1159669)
и [1159670](https://api.dane.gov.pl/1.4/resources/1159670), CC0). Звонки не нужны:
проба прогоняет одно и то же синтетическое телефонное аудио с обычным Vosk,
со словарём и со словарём с повторным распознаванием без ограничения при
отсутствии имени. На выходе — только количества верных, неверных и отсутствующих
ответов и медианы задержки. Результаты для имён вне словаря считаются отдельно.
Для проверки размера списка добавьте к первой команде `--extended` (ещё восемь
имён), а ко второй — по одному `--dictionary /path/to/extra-names.json` на
каждый дополнительный список. JSON использует те же поля `female` и `male`.
Обычное распознавание выполняется один раз на реплику, а все списки получают
одинаковое аудио.

#### Проверка первого ответа и повтора на записях людей

Запишите ответы на вопрос `Jak masz na imię?` от нескольких согласившихся
участников. Используйте назначенные тестовые имена, в том числе редкие и вне
словаря. Для повтора запишите отдельную реплику с явным именем, например
`Mam na imię Łucja.`: она подходит и после переспроса, и для исправления.
Обрежьте запись сразу после окончания речи или отметьте конец речи в `speechEndMs`.
Переведите каждый фрагмент (до 4 секунд) в телефонный формат без WAV-заголовка:

```bash
ffmpeg -i first.wav -ac 1 -ar 8000 -f mulaw first.mulaw
```

Локальный манифест JSON, пути считаются относительно его директории:

```json
[
  {
    "speaker": "p01",
    "name": "Łucja",
    "first": { "file": "first.mulaw", "speechEndMs": 950 },
    "retry": { "file": "retry.mulaw" }
  },
  { "speaker": "p02", "name": "Anna", "first": null, "retry": { "file": "after-silence.mulaw" } }
]
```

`first: null` имитирует тишину; `retry` необязателен. Запустите локальный CPU
Whisper Small и задайте `VOICE_WHISPER_SMALL_PORT`, `VOICE_PIPER_BIN` и
`VOICE_PIPER_REPLY_MODEL` как в предыдущих проверках. Из `backend/`:

```bash
GLOSO_NAME_RECORDINGS_MANIFEST=/path/to/manifest.json \
npm test -- tests/http/twilio-name-recordings.probe.test.ts --disableConsoleIntercept
```

Проба проходит через подписанный локальный поток и штатное распознавание
имени. Контакт и начало заявки заданы стендом; реальных звонков и отправок нет.
Отчёт показывает только агрегаты: первые ответы внутри и вне базового словаря,
результаты повтора отдельно после тишины, пропущенного имени и неверного имени;
число неудачных первых ответов без измеренного повтора; задержку от конца речи до получения
пакета с озвученным именем на локальном стенде, отдельно время распознавания
и синтеза. Если `speechEndMs` пропущено, точкой отсчёта считается конец файла.
После подачи записи или имитации тишины стенд ждёт ответ не больше 12 секунд.
Успешный повтор не увеличивает долю правильных первых ответов. Численный
результат на контрольных записях сам по себе не подтверждает качество реальной
телефонной линии.

Отдельно можно проверить, что настоящая локальная модель принимает JSON-схему
и выбирает второй предложенный слот. Запустите `llama-server` с поддержкой
`response_format: json_schema` на порту `8180` с контекстом `-c 4096`
(проверено на `b7758` с Qwen2.5-3B-Instruct Q4_K_M). Этот тест подставляет
готовый синтетический текст вместо распознавания и использует заглушку Calendar:

```bash
GLOSO_TEST_LOCAL_INTENT_MODEL=1 VOICE_LOCAL_MODEL_PORT=8180 \
npm test -- tests/http/twilio-media-streams.test.ts -t 'books the second slot using the local structured model'
```

Чтобы на одном локальном потоке проверить произнесённую польскую дату, выбор
слота и подтверждение, используйте те же пути к Piper и голосам и запустите
оба локальных сервера — Whisper `small` и `llama-server`:

```bash
GLOSO_TEST_LOCAL_CONTACT_SPEECH=1 GLOSO_TEST_LOCAL_INTENT_MODEL=1 \
npm test -- tests/http/twilio-media-streams.test.ts -t 'after a spoken Polish date'
```

Этот прогон проверяет границы диапазона, переданного в заглушку Calendar,
и содержимое тестовой записи. Внешний календарь и телефонная линия не используются.
Для воспроизводимого тестового аудио использовалась отдельная копия
конфигурации `gosia` с `inference.noise_scale=0` и `inference.noise_w=0`;
голос, озвучивающий ответы, использовался с обычными настройками.

Для сквозной проверки с теми же локальными движками, штатным каталогом и
обработчиками записи и Relay запустите интеграционный тест. PostgreSQL создаётся
отдельно для каждого сценария; Calendar, SMS и входящий звонок имитируются.
Тест голосом исправляет имя и сверяет его с именем в событии Calendar и в тексте Relay SMS:

```bash
GLOSO_TEST_LOCAL_CONTACT_SPEECH=1 GLOSO_TEST_LOCAL_INTENT_MODEL=1 \
npm run test:integration -- tests/integration/tools-http.integration.test.ts \
  -t 'runs the signed local voice flow on PostgreSQL'
```

### Отдельный Media Streams probe для тестового звонка

Основной backend с `VOICE_RUNTIME=media-streams` допускает AI только на
`TWILIO_VOICE_NUMBER` от `TWILIO_TEST_CALLER_NUMBER` или необязательного
`TWILIO_SECOND_TEST_CALLER_NUMBER`. Сравнивается исходный `From` подписанного
webhook; звонки с неизвестным или скрытым `From` завершаются до обращения к
Twilio API и PostgreSQL. Чтобы проверить ввод другого контакта на тестовой линии,
позвоните с разрешённого номера и откажитесь от использования Caller ID.

Для локальной проверки двух маршрутов в одном backend оставьте `VOICE_RUNTIME=sip`
и задайте `TWILIO_MEDIA_STREAMS_TEST_NUMBER`, отличный от `TWILIO_VOICE_NUMBER`.
В одной базе должны быть две мастерские с соответствующими номерами профиля
`twilio-ie1`. Оба номера используют один входящий webhook и тот же список
разрешённых тестовых звонящих. Только `TWILIO_MEDIA_STREAMS_TEST_NUMBER` пойдёт
в Media Streams; `TWILIO_VOICE_NUMBER` останется на SIP. Если речевой модуль
не загрузился, Media Streams вернёт `503` для резервного ответа Twilio, а SIP
останется доступен. Настройки читаются при запуске backend.

`npm run voice:media-probe` запускает отдельный сервер на `127.0.0.1:4182`
(`HTTP_PORT` переопределяет порт). Он проверяет Whisper `small` и Piper на
короткой синтетической фразе до открытия порта, а затем допускает один
подписанный входящий звонок на тестовый номер от разрешённого абонента.
Свежесть звонка проверяется через Twilio IE1. Для следующего звонка нужен новый
запуск probe; закрытие WebSocket само по себе не даёт нового допуска.

Перед запуском подготовьте Whisper `small` и польский голос Piper, как описано
выше. Передайте существующие `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`,
`TWILIO_VOICE_NUMBER` и `TWILIO_TEST_CALLER_NUMBER` через окружение. Например:

```bash
NODE_ENV=development \
TWILIO_PUBLIC_ORIGIN=https://voice.example.test \
VOICE_WHISPER_SMALL_PORT=8179 \
VOICE_PIPER_BIN=/path/to/piper \
VOICE_PIPER_REPLY_MODEL=/path/to/pl_PL-darkman-medium.onnx \
npm run voice:media-probe
```

Для локальной проверки готовности используйте `GET /health/ready` (`204`).
При отдельном тесте через Twilio входящий webhook — `POST /twilio/voice/inbound`;
URL потока и callback `/twilio/voice/media-status` уже задаются в TwiML.
После звонка введите `status` в терминале: probe покажет, какие отметки получены,
причину отключения и разницы между отметками Gloso и Twilio, без телефонов и
идентификаторов звонка. Это сравнение времён по двум часам, не расчёт AI-минут.
Для отдельного звонка с пятисекундной паузой до готовности запустите
`npm run voice:media-probe -- --delay-readiness`. Поле
`twilioStartReceivedBeforeReady` показывает, успело ли подписанное событие
начала потока прийти в Gloso до готовности модуля; этот порядок не зависит от
синхронизации часов. Если звонящий завершит вызов во время паузы, приветствие
не начнётся.
После выбора контакта probe воспроизводит техническое прощание и завершает звонок;
Calendar, Relay, Mistral и пилотный учёт в этом запуске не участвуют.

## Явные локальные миграции

- `npm run db:generate` — offline SQL/snapshot по `schema.ts`, без credentials.
- `npm run db:check` — согласованность Drizzle snapshots, **не runtime-проверка БД**.
- `npm run db:fingerprint` — обновить ожидаемый catalog fingerprint на **новом
  временном PostgreSQL 16**, без URL к рабочей БД; после изменения миграций нужен
  review diff и повтор тестов. Не запускать как «ремонт» runtime schema drift.
- `npm run db:migrate` — отдельный local-only runner, **не вызывается HTTP-сервером**.

Исходники — `src/infrastructure/database/schema.ts`, SQL/snapshot/journal —
`drizzle/0000_local_core.sql` и `drizzle/meta/`. Нет seed реальных данных.
Типы bigint в приложении — JS bigint, в SQL defaults — SQL `0`: Drizzle Kit
0.31.11 не сериализует bigint literal в snapshot. Regex телефона использует
`[+]`, чтобы TS/template escaping не терял буквальный плюс.

Runner требует **отдельные** `MIGRATION_DATABASE_URL` и
`MIGRATION_CONFIRM_DATABASE` (точное имя целевой БД), `NODE_ENV=development|test`
и `PROVIDER_MODE=mock`. Только numeric loopback `127.0.0.1`/`[::1]`; необязательный
query `host=/absolute/unix/socket/directory` разрешает private Unix socket.
Остальные query-параметры, hostname/DNS, удалённые адреса, production и системные
БД запрещены. Обычный DATABASE_URL не читается; CLI удаляет унаследованные PG*
из **своего** окружения перед созданием Client. Подтверждение имени защищает
от ошибки оператора, но не доказывает отсутствие ценных данных в локальной БД:
проверяйте цель сами. На этом этапе нужна только отдельная локальная БД.

Настройте dedicated значения вне git (шаблоны — `.env.example`). При уже
экспортированных переменных используйте `npm run db:migrate`; если они в `.env`:

```bash
node --env-file=.env --import tsx src/commands/db-migrate.ts
```

После сборки: `node --env-file=.env dist/commands/db-migrate.js`. `db:migrate`,
как и `npm start`, не загружает `.env` автоматически. В эту работу ни одна
постоянная/рабочая БД не мигрировалась, URL владельца не запрашивался.

Один dedicated Client → транзакционный advisory lock в отдельном two-int
namespace → проверка **всего префикса** Drizzle history (SHA-256 SQL + journal
timestamps) → все pending SQL/записи истории → один commit. DDL/history откатываются
вместе при ошибке; serial gaps после rollback допустимы. Старый SQL не редактируют
после применения: добавляется новая миграция. Неизвестная/изменённая история
отклоняется, не «исправляется» удалением hash/строк. Лимиты ожидания lock 10 с и
statement 30 с; после timeout можно повторить явную команду. Никаких внешних HTTP.

Используются Drizzle-generated SQL, `readMigrationFiles` и Drizzle transaction,
но не stock migrator: тот проверяет только последнюю timestamp и открывает
session transaction вне нашего serialization/history протокола. Не смешивайте
runner с параллельным `drizzle-kit migrate/push`. Hash-history **не обнаруживает
произвольный ручной ALTER** уже применённой схемы; его обнаруживает отдельная
startup catalog verification ниже. Миграции выполняются до старта приложения.

CLI выводит только fixed module/code, без URL/пароля/SQL/driver error/cause.
Успех повторного запуска означает проверенную историю, не business-readiness.

### Проверка схемы на тестовой Neon

Создайте отдельный проект Neon в **AWS Europe (Frankfurt)** с **PostgreSQL 16**
и пустой БД `gloso_staging`. Используйте прямой endpoint (без `-pooler`), роль
с правом создавать объекты в этой БД и строку подключения с одним параметром
`sslmode=require` или `sslmode=verify-full`. Команда всегда проверяет сертификат
и имя хоста. URL с паролем хранится только локально вне git или в secret store.

После сборки, с `STAGING_MIGRATION_DATABASE_URL` в окружении, из `backend/`:

```bash
NODE_ENV=test PROVIDER_MODE=twilio GLOSO_NEON_STAGING=enabled \
  STAGING_MIGRATION_CONFIRM_DATABASE=gloso_staging \
  node dist/commands/db-migrate.js
```

Этот режим проверяет версию PostgreSQL до DDL, затем применяет миграции и
проверяет историю и отпечаток каталога тем же кодом, что используется при
старте backend. Успех — `MIGRATIONS_APPLIED`. Это проверка БД; HTTP-сервер
этой командой не запускается.

### Тестовый сервис в Northflank

В тестовом проекте создайте сервис из GitHub с типом сборки **Dockerfile**,
путём `/backend/Dockerfile` и контекстом `/backend`. Используйте одну реплику,
HTTP-порт `3000` и `GET /health/ready` для проверки готовности.
Контейнер запускается от непривилегированного пользователя и не применяет
миграции автоматически.

Передайте настройки через runtime secrets Northflank: `NODE_ENV=test`,
`PROVIDER_MODE=twilio`, `GLOSO_NEON_STAGING=enabled`,
`STAGING_CONFIRM_DATABASE=gloso_staging`, `STAGING_DATABASE_URL` (прямой URL
роли приложения), `ADMIN_API_TOKEN`, `LOCAL_KEYRING_JSON` и настройки
тестового Twilio/ElevenLabs из `src/config.ts`. Для `TWILIO_PUBLIC_ORIGIN`
используйте HTTPS origin тестового сервиса без пути и без завершающего слеша.
При включённом стенде процесс по умолчанию слушает `0.0.0.0` внутри
контейнера, а допуск к AI ограничен настроенными тестовыми Caller ID.

Если конфигурация ключей новая, зарегистрируйте её audit key явной командой
`node dist/commands/audit-key-register.js --key-id <id>` до запуска backend.
Используйте миграционную/операторскую роль отдельно от постоянно работающего
сервиса. Для живого звонка также нужна настроенная тестовая мастерская.

#### Проверка Relay через Twilio IE1

В режиме `NODE_ENV=test`, `PROVIDER_MODE=twilio` добавьте в runtime secrets
`TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET` (отдельный ключ IE1),
`TWILIO_MESSAGING_SERVICE_SID` (сервис IE1 с единственным буквенным Sender ID)
и `TWILIO_SMS_TEST_RECIPIENT` (согласованный польский мобильный номер сотрудника,
отдельный от входящего Voice-номера Twilio). Для прототипа оператор может
позвонить с того же телефона, который назначен ему как сотруднику:
номер для доставки берётся из настроек мастерской, независимо от Caller ID.
Все четыре настройки
включаются вместе. У тестовой мастерской в режиме `RELAY` назначьте этот же
`employee_phone` и `sms_profile_ref=twilio-sms-ie1`. Настройки голоса и
независимый резервный обработчик Twilio сохраняются.

В тестовом агенте ElevenLabs для `POST /tools/relay` используйте тот же
Bearer и динамический заголовок `X-Gloso-Probe-Correlation`, что у `finish_call`.
Поля запроса — по [R-05](../docs/specifications/spec-http-api.md#post-toolsrelay);
для проверки используйте вымышленные данные обращения. В режиме `RELAY`
`relay_token` не нужен. При успехе ответ — `RELAY_ACCEPTED_BY_PROVIDER` с
`visit_confirmed: false`; повтор в том же звонке возвращает `OPERATION_REPLAY`
без нового SMS. Доставку проверяйте отдельно. Маршрут `/tools/context` доступен
с теми же заголовками. Без отдельной настройки Calendar маршруты бронирования выключены.

Для разовой проверки повтора на Northflank задайте
`GLOSO_STAGING_RELAY_REPLAY=enabled` и временно замените путь инструмента
`relay` на `/tools/staging/relay-replay`. Метод, Bearer, динамический заголовок
и Body остаются прежними. Сделайте один звонок с вымышленными данными:
после принятия SMS обработчик один раз отправит тот же запрос на обычный
`/tools/relay` с привязкой к текущему звонку. Успех проверки —
`replay_check: "OPERATION_REPLAY"`, одно SMS и `dispatch_attempt=1` в Neon.
`replay_check: "NOT_VERIFIED"` означает, что повтор не подтверждён; первая
отправка при этом уже принята провайдером. После теста верните URL
`/tools/relay`, опубликуйте настройки агента и уберите переменную из Northflank.

Для разовой проверки тайм-аута задайте `GLOSO_STAGING_RELAY_TIMEOUT=enabled`
и временно переключите тестовый инструмент на `/tools/staging/relay-timeout`.
Сделайте один звонок с вымышленными данными. Обработчик использует обычную
SIP-аутентификацию и реальный тайм-аут SMS-адаптера, но HTTP-запрос к Twilio
подменён ожиданием до срабатывания тайм-аута. Ожидается
`PENDING_VERIFICATION`, одна операция `UNCERTAIN` с `dispatch_attempt=1`
и отсутствие SMS. После теста верните URL `/tools/relay`, опубликуйте
настройки агента и уберите переменную из Northflank.

#### Проверка Calendar на Northflank

В отдельном тестовом сервисе с уже настроенным Twilio Voice и Messaging
укажите обе runtime-переменные:

- `GLOSO_STAGING_GOOGLE_CALENDAR_ID` — ID выделенного тестового календаря.
- `GLOSO_STAGING_GOOGLE_SERVICE_ACCOUNT_JSON` — JSON тестового Service Account
  в хранилище секретов, с правом «Вносить изменения в мероприятия» на этот календарь.

Backend примет только исходное сочетание `calendar_profile_ref=google-staging`
и заданного ID. Сначала проверьте `/health/ready` (`200`) и `GET /tools/availability`,
`GET /tools/bookings` (`405`); POST без Bearer и SIP-привязки должен быть отклонён.
Тестовой мастерской нужны режим `CALENDAR`, этот ID и профиль, рабочее расписание
и услуга. Admin API на этом стенде не открывается. Availability и bookings используют
тот же Bearer и `X-Gloso-Probe-Correlation`, что Relay. Бронирование принимает `slot_id`
из availability для этого разговора; SMS отправляется только выделенному получателю.
Без обеих переменных маршруты Calendar не включаются; неполная настройка
останавливает запуск. Production по-прежнему заблокирован.

## Запуск health-каркаса

Создайте локальный `.env` по [.env.example](.env.example), не перезаписывая
имеющийся файл. Замените placeholder Admin token новым случайным 32-byte hex
значением (например, локально через Node `randomBytes(32)`). Реальный токен не
помещается в git, документы, fixtures, логи или ответы health.

```bash
npm run dev
```

Или после сборки: `node --env-file=.env dist/main.js`. `npm start` использует
уже настроенное окружение, не загружает `.env` автоматически. Bind только
**127.0.0.1**, default port 3000, provider mode явно `mock`.
`NODE_ENV=production` **всегда запрещён**: живых адаптеров ещё нет.

| Маршрут | Сейчас |
| --- | --- |
| `GET /health/live` | 200 `{live:true}` |
| `GET /health/ready` | 503 без DB/ключей; 200 только после реальных DB/schema/cleanup/key checks и запуска maintenance |
| `/admin/*` | Bearer auth; без opt-in 404 после auth. С LOCAL_ADMIN_API=enabled — configuration/pilot/operations/audits после readiness |
| Tools/provider callbacks | Не зарегистрированы, 404; нет фиктивных записей/SMS/допусков |

Без явной DB/key configuration readiness остаётся false.
`StartupCoordinator.prepareDatabase()` выполняет DB → schema → retention cleanup,
после чего состояние **DATABASE_PREPARED**, не READY. Полный `initialize()` требует
реального key/config callback; он подключён только при LOCAL_KEYRING_JSON.
200/READY — готовность локальных зависимостей процесса, **не полнота business
workflows/проверенный допуск AI/готовность пилота**. DATABASE_URL не читается.
SIGINT/SIGTERM снимают состояние
готовности, закрывают HTTP и dedicated DB Client с ограниченным ожиданием.
Остановка процесса не является доказательством отмены внешнего эффекта.

### Реальная локальная DB-подготовка при старте

По умолчанию сервер остаётся health-only, без соединения с БД. Для явного opt-in
добавьте **оба** `LOCAL_DATABASE_URL` и `LOCAL_CONFIRM_DATABASE` в локальное
окружение (`.env.example`). Правила local-only/подтверждения те же, что для
миграций; migration URL не является fallback. Рабочие DATABASE_URL/PG* не выбирают
цель. При opt-in PG* удаляются только из окружения собственного процесса перед
созданием Client. Сначала примените миграции отдельной командой.

Настроенный процесс проверяет соединение, всю migration history и каталог БД,
затем очищает просроченные данные. Успех даёт fixed log `DATABASE_PREPARED`,
но `/health/ready` остаётся 503 без LOCAL_KEYRING_JSON. Ошибка DB/схемы/
cleanup приводит к безопасному `STARTUP_FAILED` и остановке, не к auto-migration
или частичной readiness. Эти проверки не требуют полных/активированных tenant.

`drizzle/schema-fingerprint.json` связывает SQL hashes/journal с ожидаемым
каталогом, полученным из миграций только в изолированной БД. При старте сравниваются
таблицы/колонки/types/defaults/NULL/constraints/индексы, RLS и триггеры (включая
enabled state внутренних FK-триггеров), без чтения обращений/ciphertext.
Неприменённая/изменённая миграция, лишнее поле/таблица/trigger, снятый CHECK/FK,
изменённый partial UNIQUE или отключённый FK-триггер дают отказ. Проверка read-only,
не создаёт временных таблиц/схем, shared advisory lock исключает наш migrator.
Fingerprint сейчас проверен на PostgreSQL **16.15** и fail-closed для другого
major: расширение на 17+ требует проверки deparsing/отдельного baseline, не
молчаливого игнорирования отличий. Это не защита от последующего ручного DDL,
администратора БД или согласованного rollback схемы/данных.

Очистка получает только tenant IDs по срокам, batch до 100; один tenant — одна
короткая транзакция под advisory lock и фиксированным порядком row locks R-06.
Время БД считывается **после ожидания всех locks**, не `now()` начала транзакции.
Истёкшие ссылки/операции/сессии удаляются в FK-safe порядке; неизвестная активность/
Calendar оставляет минимальный RECOVERY_REQUIRED, неизвестный расход — флаг без
нулевого/оценочного списания. Lease сам по себе ничего не освобождает. Повтор не
обнуляет минуты и не продлевает сроки, не создаёт новые алерты/dispatch.

Истёкший audit удаляется без decrypt с предварительным DETACHED у входящих links;
живой audit не читается и не перепаковывается. Due OFFBOARDING стирает config,
services/usage/gates и tenant-linked service rows, retire живой create key без
смены исходного TTL; живой audit сохраняет UUID-anchor. Пустой anchor удаляется
только без всех зависимостей. Ранний offboarding entry point ещё не реализован;
worker здесь обеспечивает очистку наступившего 14-дневного срока. Несогласованное
состояние (нет нужного recovery anchor/переполнена версия/осталась live session
на due erasure) откатывает tenant-транзакцию и оставляет readiness закрытой.

После DB/key-подготовки worker запускает тот же cleanup через 60 секунд после
предыдущего завершения, без overlap и внешних вызовов. Он работает и в режиме
DATABASE_PREPARED без ключей (decrypt для очистки не нужен). Ошибка не теряется
в фоне: fixed MAINTENANCE_FAILED, снятие readiness и остановка процесса. При
SIGTERM новый tick не запускается; текущая SQL-ошибка после остановки не создаёт
повторный сигнал. Два процесса сериализуют tenant cleanup через БД, не через timer.

Backup-restore recovery ещё не реализовано. Логический DELETE при доступной БД не доказывает физическую
ретенцию при простое/PITR. Очистка не отменяет внешний HTTP и не разрешает
переиспользование освобождённых ресурсов.

### Ключи, AuditCodec и бюджет AES-GCM

`LOCAL_KEYRING_JSON` — отдельный секрет окружения, не конфигурация из SQL/HTTP.
Он содержит ровно `audit`, `idempotency`, `slot`, `relay`, `cursor`. Каждое поле
имеет форму `{write_key_id,keys:[{id,secret_hex}]}`: 1–8 поколений, writer входит
в набор, ID соответствует `^[a-z][a-z0-9_-]{0,63}$`, secret — 64 lowercase hex
символа (32 bytes), весь JSON ≤16 KiB, без дополнительных полей. Все secret
material различны, включая поколения/семейства и Admin tokens. Генерируйте
через CSPRNG (Node `randomBytes(32)`) локально, не сохраняйте/не присылайте реальные
ключи в git/документы/чат/логи. Проверка формы не доказывает энтропию ключа.
Snapshot хранит opaque KeyObjects, не JSON с secret_hex; key material не попадает
в driver/SDK errors. Наличие key JSON без отдельной LOCAL_DATABASE_URL запрещено.

Перед стартом явно зарегистрируйте **каждый audit kid из snapshot**. При уже
экспортированном окружении: `npm run audit:key-register -- --key-id current`.
Для `.env`:

```bash
node --env-file=.env --import tsx src/commands/audit-key-register.ts --key-id current
```

После сборки — `dist/commands/audit-key-register.js`. Команда принимает только
configured audit kid, проверяет готовую схему и local-only target, записывает
несекретный ID/counter=0 только при отсутствии строки. Повтор **не сбрасывает**
расход; нет команды decrement/reset/refund и нет автоматического upsert при
старте/шифровании. Самих AES/HMAC secrets в БД нет. Профиль `current` — пример
идентификатора, не готовый ключ; генерация/хранение/rollout остаются у оператора.

Startup проверяет наличие budgets, остаток writer cap и сохранённые живыми
сессиями idempotency generations; по audit keyset pages ≤100 аутентифицирует
только неистёкшую encrypted projection, не отдавая plaintext/полные rows в API.
Неверный/отсутствующий key, tag/AAD или malformed 6-byte payload закрывает startup,
не маскируется пустым аудитом. Проверка не шифрует и не расходует reservations.

AuditCodec — строго AES-256-GCM, CSPRNG nonce 12 bytes, ciphertext ровно 6 bytes,
tag 16 bytes. Payload: версия 1, signed int32 минут (`-1=null`, `0` не unknown),
один из трёх outcome/null. Canonical AAD связывает UUIDs/UTC hour/720h expiry/
format/kid/**decimal bigint revision**. Нет персональных полей/encrypted JSON.
До crypto — shape/size/expiry, до выдачи plaintext — успешная GCM authentication;
временные plaintext buffers очищаются. Ошибки только безопасные fixed codes,
без вложенного Zod/crypto/SQL exception. Факт AI/правомерность outcome проверяет
внутренний lifecycle-координатор, не шифр сам по себе; подлинность свидетельства
обязан обеспечить будущий provider adapter.

`AuditBudgetStore` использует **отдельный Pool**, atomic autocommit UPDATE до
tenant transaction, count 1–256 и cap 2^24 на audit key. Синхронный одноразовый
permit расходуется до RNG/cipher; rollback, nonce collision, unused reservation
или crash не возвращают квоту. Нет SQL/secret-store network из codec. Ошибка
idle-client Pool безопасно отключает issuer, не отдаёт наружу raw SDK stack.

Codec-level `rewrap` аутентифицирует старый key, меняет только writer/nonce/tag/
ciphertext/revision; hour/expiry/payload не продлевает. Same-writer no-op не
шифрует заново и не тратит quota; overflow/expired/wrong key — отказ. Это ещё
**не самостоятельная persisted rotation**: lifecycle repository уже применяет
tenant-lock/revision-CAS при изменении проекции, но отдельного rotation worker нет.
Нет восстановления истёкшего аудита,
внешнего dispatch или повторной SMS. Старые ключи не удаляют по одному переключению
writer; срок verification slot/relay/cursor нельзя вывести по отсутствию SQL
ссылок. Kid/material неизменяемость, остановка старых writers и backup restore
с потерянным counter требуют deployment/DR доказательств, а не JSON validation.

Ответы health/ошибок — no-store, без ETag/conditional 304/X-Powered-By/CORS.
Неподдержанные методы/query/GET body отклоняются. Нет request/body/SDK/SQL logging;
bootstrap log принимает только фиксированные module/code, не Error/context.
Для девяти Admin операций реализованы strict JSON/DTO/выходные allowlists и
локальные rate limits; остальные business endpoints R-05 ещё не реализованы.

### Внутренний AI lifecycle и однократное списание

`ApplyAiFacts` принимает отдельно доверенную identity и strict technical evidence:
CONNECTED, END_UNCONFIRMED или финальный ENDED с известным/неизвестным присутствием
AI и nullable AI-seconds. Точные времена/секунды остаются в памяти, Date inputs
копируются до ожиданий; сохраняются только UTC-часы и целые списанные минуты.
Проверка формы **не доказывает подлинность** AI-участка Twilio. Use case не
подключён к `main.ts`, HTTP, LLM tools или provider callbacks, не создаёт допуск.

`PgCallLifecycleRepository` получает заранее committed EncryptionPermit, затем
общий tenant advisory/row-lock order и свежее DB time. Session/usage/свой call gate,
живой authenticated audit с revision-CAS и recorded flags/technical alerts
обновляются одним commit. Нет SQL reservation, provider/secret-store HTTP под
tenant locks. Повтор не списывает и не шифрует заново; окончание пилота/пауза/
offboarding не отменяют учёт уже допущенного разговора и не сбрасывают recovery.

Неизвестный конец удерживает gate; доказанный конец с неизвестной длительностью
оставляет ENDED/PENDING и технический сигнал, освобождая только свой call gate.
Это **не разрешение нового допуска**: будущий admission обязан проверить PENDING
учёт/постоянный usage recovery. NOT_CONNECTED/0 отличается от CONNECTED/0:
только второй создаёт аудит. Конфликт сохранённых часов/минут не исправляет
баланс автоматически; один usage signal ограничен исходным окном сессии.

Expired audit detach/delete выполняется без decrypt, DETACHED не relink/upsert;
ошибка authentication живого аудита откатывает весь settlement. Missing/expired/
erased/rejected session не воскрешается. Nonce UNIQUE — единственная retry-причина,
максимум три локальные транзакции без refund. BEGIN/SQL/COMMIT failures безопасно
скрыты, checkout освобождается с discard; неизвестный COMMIT не повторяется вслепую.

Audit outcome берётся из разрешённой технической проекции операций; BOOKING_CREATED
не превращается в ERROR при отказе дочерней SMS. Эти тестовые операции внесены
fixtures: атомарное завершение Calendar/Relay, admission/reconciliation adapters,
Admin reader реализован ниже; Telegram dispatch ещё не реализован.

### Внутренний допуск AI и потерянное завершение

`AdmitCall` принимает только доверенную техническую identity (tenant/profile/
opaque incoming identity), не JSON модели и не телефон звонящего. До транзакции
проверяются tenant-specific readiness и holiday coverage; `DEPENDENCY_UNAVAILABLE`
не создаёт строку и не выдаёт `allowed=true`. Под общим tenant lock
`PgCallAdmissionRepository` заново проверяет lifecycle/config/pause/pilot/gates/
usage, ищет `admission_key` HMAC-SHA256 по всем retained поколениям `idempotency`
keyring и создаёт ровно один `ADMITTED/PENDING/OPEN` с `start_owner_token`,
`expires_at=first_seen+168h`, `ai_deadline_at=first_seen+max_ai_seconds` и
`call_gates.BUSY`. Повтор identity — `ADMISSION_REPLAY` без нового owner/окна/gate;
повтор после durable `REJECTED` не становится допуском даже после активации
пилота/снятия паузы. `TENANT_UNAVAILABLE`/`TENANT_OFFBOARDING` не создают строку.

L6 deadline reconciliation выполняется в том же admission под tenant lock:
истёкший `ai_deadline_at` у `ADMITTED/ACTIVE` даёт `END_UNCONFIRMED`, сохраняет
`BUSY/PENDING`, ставит `lifecycle_alert_recorded` и один
`AI_RECOVERY_REQUIRED/AI_END_UNCONFIRMED` alert с expiry не больше сессии. Это
сигнал сверки, не освобождение gate и не оценка минут. `ENDED/PENDING` и
`usage_recovery_required` дают `USAGE_UNRESOLVED`; оценочное/нулевое списание не
подставляется. Use case не подключён к HTTP/main: реального verified Twilio/
ElevenLabs evidence, provider refs и dispatch-capable adapter ещё нет, поэтому
живой composition остаётся fail-closed. Operation workflow BOOKING/RELAY_SMS,
metadata-only reconciliation и ручной resolve остаются следующими.

### Dispatch-слой: порты и stateful mock control plane

Чистые порты `CalendarPort`, `SmsPort`, `CallContextResolver`, `TechnicalAlert`
(см. `spec-local-core-contracts`): tagged unions, conservative `UNKNOWN`, нет
SDK/провайдера в domain. `DispatchBooking`/`DispatchRelay` в `bookings`/`relay`
оркеструют claim→authorize→provider→finalize, **всё провайдерское HTTP вне
SQL-транзакций**, максимум один insert/одна отправка, in-memory тело/контент,
никакой PII в БД/логах. `HttpCalendarPort`/`HttpSmsPort` — консервативные HTTP
адаптеры (5/5/10s, no redirects, no retries, no PII в ошибках). Локальный
**external** stateful mock provider (`npm run mock:provider`, отдельный процесс,
`/__mock__/*` control plane, `MOCK_TERMINAL`, production отклоняется) переживает
рестарт backend. `LocalMockCallContextResolver` — local-only verified transport
(Bearer 64-hex + `X-Test-Call-Id`, production отклоняется). Реальные
Google/Twilio адаптеры заблокированы V-02…V-06; offboarding Admin ещё нет
(read-only автосверка recovery + `SMS_FAILURE`/`sms_alert_recorded` + HTTP Tools шаг 1 реализованы);
HTTP Tools `/tools/context`,`/tools/bookings`,`/tools/relay` + `INCOMPLETE_REQUEST` + `PgCallContextResolver`
(server-side binding, trusted context only; production V-02 blocked; local-mock `TOOLS_MOCK_TOKEN`+`X-Test-Call-Id` non-prod);
`/tools/availability`,`relay_token`,`BOOKING_SMS`,SMS-renderer,`RELAY_*`-основания `CALENDAR_*`/`UNKNOWN_SERVICE`/`NO_SLOTS` — шаг 3;
`NoDispatchAdapterLocalReadiness` остаётся fail-closed.

### Единственная первичная операция разговора

`ClaimOperation`/`AuthorizeOperation`/`FinalizeOperation` и
`PgCallOperationRepository` реализуют одну первичную операцию `BOOKING` или
`RELAY_SMS`. Под общим tenant lock `claim` ищет стабильный operation key
(HMAC-SHA256 `idempotency`-ключом, закреплённым за сессией), требует
`ACTIVE/CONNECTED` + `CONFIGURED`, создаёт `PENDING/PREPARED` с owner token,
переводит сессию `OPEN → IN_PROGRESS` и для BOOKING занимает
`booking_gates.BUSY` со стабильным `external_ref` (32 lowercase hex) и исходным
calendar/profile. Ключ BOOKING — только call/service/UTC start/end из
проверенного slot token; Relay — один ключ на call, без текста/телефона/intent.

`authorize` — единственный CAS `PREPARED → AUTHORIZED` (`dispatch_attempt=1`) с
повторной проверкой lifecycle/режима/config_version и живого gate; проигравший
не вызывает провайдера. `finalize` фиксирует `COMPLETED`/`FAILED`/`UNCERTAIN`:
успех — `HANDLED` и неистёкший аудит `BOOKING_CREATED`/`RELAY_SENT`; доказанный
отказ — `OPEN` с освобождением gate и `ERROR` без выдуманного визита/минут;
неизвестный исход — `UNCERTAIN`, gate `RECOVERY_REQUIRED` со ссылками и один
`CALENDAR_RECOVERY_REQUIRED/CALENDAR_OUTCOME_UNKNOWN` alert. Повтор того же
финала — `REPLAY`; другой ключ при `IN_PROGRESS/UNCERTAIN` —
`PENDING_VERIFICATION`; после `HANDLED` — `CALL_ALREADY_HANDLED`; `FAILED`
освобождает возможность для другого слота, но не повторяет тот же ключ.
Провайдерский HTTP здесь не выполняется; dispatch и recovery — отдельные use cases ниже.

### Recovery check/resolve для зависшей BOOKING

`CheckRecovery`/`ResolveRecovery` + `PgBookingRecoveryRepository` реализуют R-03
поверх `booking_recovery_checks`. `check` под общим tenant lock сверяет
`owner_version`/`operation_id`; живой lease даёт `OPERATION_IN_PROGRESS` без
отмены чужого запроса, потерянный lease отзывает owner (PREPARED → сразу
`NEVER_AUTHORIZED`, AUTHORIZED → `UNCERTAIN` + `RECOVERY_REQUIRED` + один alert),
затем **вне SQL-транзакции** выполняется ровно один read-only `inspectEvent`.
Наблюдение (`MATCHED`/`NEVER_AUTHORIZED`/`TERMINAL_NO_CREATE`/`NOT_FOUND`/
`MISMATCH`/`UNAVAILABLE`) сохраняется одной строкой с `valid_until = min(now+5m,
operation expiry)`; более сильное доказательство не понижается, исходная
identity не пересоздаётся. `NOT_FOUND`/`MISMATCH`/`UNAVAILABLE` не дают
eligible outcome и не освобождают gate.

`resolve` требует привязанный `RECOVERY_REQUIRED`, точные gate/operation/check
версии, живые operation/session/check и совпадение observation → outcome с
dispatch shape (`NEVER_AUTHORIZED` только при отозванном `PREPARED/0`;
`MATCHED`/`TERMINAL_NO_CREATE` только при `AUTHORIZED/1`). Успех:
`COMPLETED/BOOKED` + `HANDLED` + живой `BOOKING_CREATED`;
`CONFIRMED_NOT_CREATED`: `FAILED/REJECTED_NO_EFFECT` + `OPEN` без primary ref +
`ERROR`, где применимо. Gate освобождается в `IDLE`, check удаляется, пишется
`RECOVERY_RESOLVED` admin action; повторный resolve — `409`. Истёкшие ссылки
дают минимальный `RECOVERY_REQUIRED` и `409 RECOVERY_REFERENCES_EXPIRED` без
поиска в Calendar. Admin DTO — strict 2 KiB body, версии decimal strings,
отдельный лимит 10 recovery-запросов/минуту на tenant; тело Admin не содержит
event id/evidence — наблюдение формирует только сервер, а без
`MOCK_PROVIDER_URL` Calendar fail-closed.

Входящие события звонка можно проверить с тем же loopback mock-провайдером:
задайте отдельный `MOCK_CALL_EVENTS_TOKEN` (64 строчных hex-символа) и используйте
`POST /internal/test/calls/admit`, `/connected`, `/complete` с этим Bearer-токеном.
Поля фикстур и ответы описаны в [R-05 §5](../docs/specifications/spec-http-api.md#5-нормализованные-события-и-допуск).

### Внутреннее создание tenant и администрирование пилота

`CreateTenant` принимает strict нормализованные настройки без schedule/pause/
lifecycle/usage из JSON. Проверяются Unicode code points/scalars, полные phone
metadata с PL для локальных 9 цифр, уникальные ISO country codes и server profile
allowlist; resource/profile задаются парой. Сохранить неполную настройку разрешено.
Новый UUID получает закрытую неделю из семи дней, пустой каталог, неактивный
pilot_usage и IDLE gates; нет upsert конфигурации к старому пустому якорю.

Create key — `issued_seconds:uuid_v4`; хранится только SHA-256 с точным domain
separation, tenant UUID и исходное 168-hour окно. Schema проверяется до key lookup.
Live replay возвращает только прежний UUID, не применяет изменённые настройки,
не проверяет новые ресурсы и не блокирует старый tenant. RETIRED → CONSUMED,
отсутствующий stale key → WINDOW_EXPIRED. Freshness проверяется временем БД
до verifier и повторно в завершающей транзакции.

Read-only `ResourceAssignmentVerifier` вызывается вне SQL locks; UNKNOWN,
UNAVAILABLE, несовпавшие kind/ID/profile не разрешают привязку. Реального или
автоматически успешного verifier нет. При явном Admin opt-in можно настроить
статические synthetic fixture verdicts, без доступа к провайдерам; необъявленное
возвращает UNKNOWN. SQL unique не доказывает безопасное
переиспользование ресурсов. Конкурентный create loser полностью откатывает draft/
history и читает winner key; даже binding UNIQUE того же ключа даёт replay, не
ложный RESOURCE_IN_USE. Иной ключ не перехватывает ресурс. COMMIT uncertainty
не повторяется автоматически.

`ManagePilot` / Pg pilot repository сериализуют первую ручную активацию и паузу
с admin_actions. Первая активация требует CONFIGURED/полноту/expected version,
но не увеличивает config_version. Повтор в CONFIGURED возвращает прежние даты и
текущий расход даже со старой версией/неполной текущей настройкой. OFFBOARDING,
due erasure и пустой якорь не реактивируются. Даты рассчитывает локальный
`WarsawPilotCalendar`: 14 календарных дней, spring gap вперёд, осенью поздний
повторяющийся момент D-076. Это не алгоритм исправления времени визита.

Пауза/resume меняют только флаг и config_version при реальном изменении; stale
version даёт конфликт, нормализованный актуальный no-op не пишет history.
Баланс/срок/recorded flags/gates и текущий разговор не сбрасываются. SQL/history/
calendar failure откатывают mutation целиком. Общий Pool transaction helper
всегда освобождает checkout, включая BEGIN failure; неизвестный COMMIT не retry.

Эти use cases подключены к HTTP/main **только при LOCAL_ADMIN_API=enabled**, явных
локальных DB/ключах и успешной readiness. Добавлены ReadTenant/PgTenantViewRepository:
согласованная allowlisted конфигурация/каталог, strict output schema, OFFBOARDING
только до erase_after; stale/erased/malformed config не сериализуется как успех.
ConfigChanges PATCH и services/schedule replacement также подключены; offboarding
entry point, status и AI admission ещё не реализованы. Живой маршрут запрещён.

`ReadAdminRecords`/`PgAdminRecordsRepository` подключают GET operations/audits:
строгие limit 1..100 (default 50) и cursor, UUID keyset, без OFFSET/total/фильтров.
`HmacAdminCursor` использует отдельное семейство ключей, canonical ASCII payload,
constant-time HMAC-SHA256 verification, scope tenant/resource/limit. TTL ≤15 минут
и не позже expiry последней возвращённой строки, с округлением вниз до секунды.
После ожидания locks проверяются cursor и свежий DB time, затем только живые
строки. Аудит целиком аутентифицируется до ответа, ещё раз фильтруется по expiry;
повреждённая строка/ключ даёт 503 без частичной страницы. Никаких encryption
metadata/call/provider refs/секунд или точных created_at в ответе. Null не равен 0.
Операционные страницы недоступны после erase_after; аудит читается и с пустого
существующего UUID-якоря. GET не создаёт history, не меняет TTL, не делает rewrap
и не восстанавливает удалённые строки. Наличие страницы не доказывает AI admission.

`MutateTenant` валидирует strict частичный patch/полную замену каталога/расписания.
Изменённые non-null resource candidates проходят verifier вне транзакции, после
чего version/lifecycle/gates проверяются заново под общим lock order. Неизменённая
привязка/no-op не требует новой verification. Смена profile ref считается сменой
principal; ротация credentials того же профиля сюда не относится. Calendar ID/
principal не меняется при не-IDLE booking gate/незавершённой BOOKING, voice/agent
при call gate/незавершённом AI. Даже истёкшее окно само по себе не доказывает
прекращения: минимальный recovery не сбрасывается. Основной режим/получатель/
параметры/каталог/расписание могут меняться без отмены исходных внешних прав.

Реальное изменение увеличивает config_version один раз с admin_action в том же
commit; актуальный нормализованный no-op не пишет историю/updated_at. Возвращаемая
TenantView проверяется **внутри** этой транзакции, не отдельным read после commit.
Устаревший version/SQL/output error откатывает всё; неизвестный COMMIT не retry.
Другие tenant/пилот/расход/gates/исходные операции/create ledger не переписываются.

Каталог — максимум 200 **всех сохранённых** строк, включая disabled. id=null
просит новый UUID; свой ID обновляется, неизвестный/чужой — одинаковый 404.
Пропущенное отключается без DELETE, limit проверяется под tenant-lock. После
потери ответа с id=null нужен GET и server IDs, не слепая повторная вставка с
новой версией. Расписание требует семь дней/strict Gregorian exceptions,
сортирует интервалы/даты, объединяет только соседние интервалы, сохраняет перерывы,
отвергает overlap/duplicates/ночные интервалы; конец 24:00 разрешён. Это ещё не
UTC/DST расчёт свободных слотов и не HolidayCalendar.

### Операторский оффбординг мастерской

В `backend/` с экспортированными настройками локальной БД
(`LOCAL_DATABASE_URL`, `LOCAL_CONFIRM_DATABASE`, `PROVIDER_MODE=mock`) и текущим
`LOCAL_KEYRING_JSON`:

```bash
npm run tenant:offboard -- --tenant-id <uuid> --expected-config-version <decimal>
```

Возьмите `config_version` из текущей конфигурации мастерской. Команда выдаёт
только UUID, код и, для `OFFBOARDING`, исходные сроки. Повтор до стирания
возвращает те же сроки. `CONFIG_VERSION_CONFLICT` и `TENANT_NOT_FOUND`
завершаются с кодом выхода 1, `OFFBOARDING` и `ALREADY_ERASED` — с 0.

Новые допуски, бронирования, Relay и ещё не авторизованные повторы SMS
блокируются сразу. Уже авторизованные запросы и учёт разговора продолжаются в
исходном окне. Стартовая и периодическая очистка удаляют конфигурацию и
привязки БД после истечения операционных окон, сохраняя UUID для живого аудита.
Внешняя отвязка в Twilio, ElevenLabs и Google выполняется оператором отдельно.

### Ручной opt-in Admin HTTP

В [.env.example](.env.example) — новые LOCAL_ADMIN_API/LOCAL_ADMIN_FIXTURES_JSON;
[отдельная инструкция](../docs/specifications/spec-local-admin-testing.md) создаёт
private cluster/socket, секреты в памяти/private файле вне git, явно применяет
миграции/регистрирует audit key и показывает curl/Postman. Имеющийся `.env` и
рабочая БД не меняются. Режим без opt-in остаётся health-only.

JSON читается только для authenticated implemented route, лимиты 512 KiB/2 KiB,
UTF-8/MIME без compression, запрет дубликатов decoded keys/непарных surrogate/
nesting >12/non-object root, GET body/query и duplicate create headers. Ошибки —
только фиксированные пути/коды без Zod/parser payload. Header/body/controller
budgets 10/5/30 секунд; read timeout не отменяет уже совершённый commit. Admin
60/min/process на единую identity обоих tokens, unauth 30/min/socket IP, bounded
TTL map; X-Forwarded-For не доверяется. No-store/нет ETag/304/CORS/технологических
заголовков, 405/Allow без автоматического HEAD для GET tenant.

Synthetic verifier принимает лишь явно перечисленные mock profiles/тестовый номер/
mock-agent-*/mock-calendar-*@example.invalid и fixture verdict. Это по-прежнему не
реальное assignment/reuse proof: dispatch-capable `HttpCalendarPort`/`HttpSmsPort`
говорят только с локальным mock control plane и не проверяют владение ресурсом.
Production, произвольные реальные ресурсы и скрытые тестовые полномочия запрещены.

## Структура

- `src/main.ts`: composition/процесс без миграций и внешних вызовов.
- `src/config.ts`: Zod env projection, explicit mock/loopback, запрет production.
- `src/http/`: health, Admin auth/rate/strict transport и девять opt-in операций.
- `src/shared/domain/`: общие доменные порты (пока Clock), без env/HTTP/SQL.
- `src/shared/application/`: startup barrier и non-overlapping maintenance loop.
- `src/infrastructure/`: safe log, key snapshot, AES-GCM codec и `database/` adapters.
- `src/commands/db-migrate.ts`: отдельная explicit migration command, не HTTP startup.
- `src/commands/audit-key-register.ts`: local deployment registration без секретов в SQL.
- `drizzle/`: SQL, snapshot, journal и ожидаемый catalog fingerprint.
- `src/modules/audit/{domain,application}/`: narrow projection/ошибки/порты, без SDK/SQL.
- `src/modules/calls/{domain,application}/`: monotone lifecycle, внутренний ApplyAiFacts и AI admission/durable refusal.
- `src/modules/bookings/{domain,application}/`: Calendar-порт, dispatch/recovery rules и use cases.
- `src/modules/access/domain/`: округление проверенных AI-seconds, без биллинга/возврата.
- `src/modules/tenants/{domain,application}/`: настройки/полнота, create/read/mutate, canonical daily intervals и strict DTO.
- `src/modules/access/application/`: внутренние activate/pause, tenant status и admission blockers/readiness.
- `src/modules/relay/` и `src/modules/notifications/`: пока только границы/README, business use cases не написаны.
- `tests/`: unit/HTTP/architecture и isolated PostgreSQL/migration/schema fixtures.

Import cycles/domain dependencies проверяются тестом каркаса; это не проверка
будущей межпроцессной конкурентности Calendar/Relay.

## Особенности зависимостей

1. **`skipLibCheck: true` намеренно.** Strict/noUncheckedIndexedAccess/
   exactOptionalPropertyTypes и остальные проверки нашего кода включены.
   Полная проверка чужих `.d.ts` Drizzle 0.45.4 на TS 6.0.3 ошибается на
   optional Gel/MySQL drivers и declarations других dialects. Ненужные драйверы
   и ambient заглушки не добавлены; проверка использования pg/Drizzle в нашем
   коде сохраняется. Это не успешная проверка всех upstream declarations.
2. `drizzle-kit` тянет deprecated esbuild-kit со старым esbuild 0.18.20
   (GHSA-67mh-4wv8-2f99). Узкий **override esbuild 0.25.12 только для
   `@esbuild-kit/core-utils`** устраняет цепочку. Проверены CLI `--version`,
   sync CommonJS/async ESM transforms. `audit fix --force`/откат Drizzle не
   выполнялись. Deprecated-loader warnings остаются; при обновлениях повторять
   CLI/transform/integration tests и audit.
3. `npm ci --ignore-scripts` не исполняет сторонние install hooks. Prebuilt
   platform packages работают на проверенном Linux x64; иные платформы требуют
   своей проверки. Override/нулевой audit не являются security-аудитом.

## Проверено и что дальше

01.12.2026: **419 unit/HTTP/architecture/toolchain tests + 179 integration tests**,
typecheck/build. Чистый npm ci проверен на предыдущем milestone; зависимости
не менялись. Полный npm audit — 0 известных vulnerabilities на момент проверки.
Это не A-01–A-35/V-приёмка целиком.

Проверены apply/reapply, два действительно ожидающих lock CLI-процесса, rollback
начальной/upgrade миграции, полный hash-history и отказ небезопасному env.
Скомпилированный `dist/commands/db-migrate.js` отдельно прошёл apply/reapply smoke
на новой временной БД с корректным поиском migration artifacts и безопасными логами.
Catalog parity сравнивает 14 таблиц/144 поля, defaults, все CHECK/PK/UNIQUE/FK и
partial indexes с SQL-блоками R-01–R-06, исполняемыми отдельно в reference schema.
Generated names не сравниваются; эквивалентные `\+`/`[+]` нормализуются.
Негативные проверки данных сверяют SQLSTATE, а не просто любую ошибку.
Schema constraints не доказывают порядок бизнес-переходов, криптографию или
подлинность provider evidence.

Проверены startup schema drift/no-auto-migration, cleanup при неизвестных исходах,
live/expired audit, detach, due offboarding/UUID/tombstones, rollback/конкурентность/
overflow, граница expiry после ожидания lock и batch >100. Отдельные HTTP-процессы
при старте/рестарте реально готовят/чистят private DB и остаются not-ready без
key checks. Все проверки — только на новых временных PostgreSQL clusters.

Проверены независимый AES decode/AAD wire format, все три outcome/null и minute
boundaries, tamper/strict decode/expiry/rotation/overflow, registration/cap/race/
rollback/SQL round-trip, live audit authentication после первой страницы,
небезопасный env/CLI, readiness 200 только с реальными key checks и закрытие
процесса при потере БД. Все секреты fixtures генерируются заново, не хранятся в git.

Проверены lifecycle replay/out-of-order/known zero/unknown duration/conflicts,
атомарный rollback SQL/crypto, expiry/detach, nonce retry/exhaustion и смена writer
только при реальном изменении. Два отдельных worker-процесса действительно ждут
tenant lock и получают APPLIED/REPLAY с одним списанием/аудитом. Потерянный ответ
после реального COMMIT не повторяет транзакцию; следующий replay видит 42, не 45.
Это не два полноценных HTTP backend с внешним surviving mock Calendar/SMS.
Собранные `dist` lifecycle/repository/codec/keyring/budget отдельно прошли smoke
на новой private PostgreSQL: CONNECTED → unknown duration → verified 61 seconds
→ 2 минуты → REPLAY, authenticated audit и итоговый баланс 41.

Проверены admission replay/key rotation/durable rejection, все DB blockers,
`AI_BUSY`/`USAGE_UNRESOLVED`, offboarding/unknown/erased tenant, expired-row
unique race, два одновременных admission/replay под tenant lock и L6
deadline→`END_UNCONFIRMED` с одним alert без освобождения gate/списания.
Это не реальный Twilio/ElevenLabs evidence и не operation workflow.

Проверены operation claim/replay/durable keys, `PENDING_VERIFICATION`/
`CALL_ALREADY_HANDLED`/`CALL_NOT_ACTIVE`/`CALL_CONTEXT_EXPIRED`/offboarding,
stale slot/service/config, единственный authorize CAS с mode/config/gate
checks, `COMPLETED`/`FAILED`/`UNCERTAIN` с gate и аудитом, повтор финала,
key rotation по закреплённому поколению и два одновременных claim.

Dispatch-слой: порты + `DispatchBooking`/`DispatchRelay` + conservative HTTP
адаптеры + внешний stateful mock provider. Проверены end-to-end на реальном
PostgreSQL + реальном HTTP mock-провайдере: один insert/одна отправка,
SLOT_CONFLICT, CALENDAR_UNAVAILABLE_BEFORE_CREATE, REJECTED_NO_CREATE→
REJECTED_NO_EFFECT, UNKNOWN→UNCERTAIN без resend/gate-освобождения, SMS retry
max 3 (1s/3s) только transient, permanent/UNKNOWN без retry, relay без PII,
provider state переживает рестарт backend. Это не live Google/Twilio (V-*),
не два HTTP backend в acceptance-прогоне.

Recovery check/resolve проверены на реальном PostgreSQL + внешнем HTTP mock
provider: IDLE/NOT_REQUIRED, MATCHED → positive resolve без
второго insert, NOT_FOUND не даёт negative resolve, lost PREPARED lease →
NEVER_AUTHORIZED + старый CAS не проходит, consumed/wrong check и stale version
дают 409, истёкшие ссылки чистятся в минимальный gate без Calendar lookup.
Read-only автосверка `ReconcileRecovery` после `UNKNOWN` (сразу/+1s/+3s + один restart-pass,
только достаточные доказательства, без второго insert). Это не live Google evidence и не A-/V-приёмка.

Далее — `/tools/availability`, `relay_token`, `BOOKING_SMS`, SMS-рендер, `RELAY_*`-основания, production V-02,
offboarding Admin и остальные use cases.
Для нового участка проверены strict config/key parsing, DST D-076, два отдельных
процесса создания/активации под реальными lock barriers, binding UNIQUE loser,
rollback history/draft, tombstones/старый key, pause-CAS и lost create/activation
COMMIT без нового tenant/пилота. Это не полный R-04/R-05 или A-/V-набор.
Compiled `dist` create/pilot/Pg/calendar отдельно прошли private-DB smoke:
создание → replay без новых настроек/verifier → pause → activate → повтор → resume,
один tenant/пилот и четыре разрешённые admin actions, без внешних HTTP.
Новый HTTP участок проверен реальными requests: auth/readiness, JSON/size/depth/
encoding/query/method/timeout/rate guards, безопасные errors/output projections,
create → GET → activate → pause/CAS/resume → restart → replay без нового tenant/
пилота. Потеря Admin DB pool закрывает процесс; read erasure проверяется после
ожидания tenant lock. Это не HTTP/внешняя A-/V-приёмка целиком.
Compiled HTTP smoke и стартовая ручная инструкция отдельно проверены на новых
private clusters: create/read/activate/pause/replay, client.env mode 600, safe logs
и штатный SIGTERM. Проверочные процессы/временные секреты после теста удалены.
Новый configuration участок проверен на PostgreSQL: mode/recovery preservation,
initial resource assignment/blocked principal changes, version/gate races между
preflight и commit, no-op/canonical schedule, service ownership/200 disabled cap,
SQL/history/overflow rollback и lost services COMMIT без повторных UUID. Два
worker-процесса дают один patch commit и один version conflict; HTTP PATCH/
services/schedule возвращают валидные TenantView, без новых provider actions.
Собранный `dist/main.js` отдельно прошёл private-DB HTTP smoke новых трёх операций,
canonical no-op, 409 stale version/404 unknown service и SIGTERM exit=0; один
service ID/четыре admin actions, только fixed logs. Проверочный кластер удалён.
Нет автомиграций при старте HTTP, live credentials, внешних Calendar/SMS/AI
запросов или развёртывания. Не запускать документарные SQL snippets на рабочей БД.
