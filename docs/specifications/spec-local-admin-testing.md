# Локальная ручная проверка Admin API

Статус на **30.11.2026**: девять Admin операций для ручного теста, **не готовый AI-пилот**.
Это локальная привязка R-04/R-05, не изменение продуктовых решений. Только
`development|test`, `PROVIDER_MODE=mock`, HTTP на `127.0.0.1`; production запрещён.
Рабочую БД и реальные данные/ресурсы/ключи провайдеров не используйте.

## Что доступно

| Метод/маршрут | Проверка |
| --- | --- |
| `POST /admin/tenants` | Создание без пилота; один UUID по create key |
| `GET /admin/tenants/:id` | Явная конфигурационная проекция и каталог, включая disabled |
| `PATCH /admin/tenants/:id` | Strict частичный patch с version-CAS, безопасные изменения привязок |
| `PUT /admin/tenants/:id/services` | Замена каталога, server IDs, отключение пропущенных без удаления |
| `PUT /admin/tenants/:id/schedule` | Полная замена расписания/параметров, перерывы и конец 24:00 |
| `POST /admin/tenants/:id/pilot/activate` | Однократная активация, 14 дней Warsaw/DST, 40 минут |
| `PUT /admin/tenants/:id/admission` | Пауза/resume с config-version CAS, без сброса срока/минут |
| `GET /admin/tenants/:id/operations` | Живые allowlisted технические операции, UUID keyset |
| `GET /admin/tenants/:id/audits` | Неистёкший authenticated аудит, только час/целые минуты/итог |

Везде нужен отдельный `Authorization: Bearer <ADMIN_API_TOKEN>`; Admin endpoints
работают только после настоящего `/health/ready` = 200. При opt-in без DB/ключей
процесс отказывается стартовать. Без opt-in прежний health-only режим сохранён:
Admin auth boundary есть, бизнес-маршрутов нет.

Status/recovery, Tools и Provider Events ещё **не подключены**.
Нет звонков, AI admission, расчёта свободных слотов, Calendar/SMS/Telegram
HTTP или изменения баланса тестовой командой. Активация означает изменение
локальной записи пилота, не подтверждение готовности телефонии.

## Чтение операций и аудита

После создания tenant по инструкции ниже можно выполнить:

```bash
curl -sS "$BASE_URL/admin/tenants/$TENANT_ID/operations?limit=20" \
  -H "Authorization: Bearer $ADMIN_API_TOKEN"
curl -sS "$BASE_URL/admin/tenants/$TENANT_ID/audits?limit=20" \
  -H "Authorization: Bearer $ADMIN_API_TOKEN"
```

Без звонков/операций ответ ожидаемо `{"items":[],"next_cursor":null}`.
Активация/настройка tenant не создаёт фиктивный аудит разговора. Не вставляйте
данные или fake ciphertext в БД ради заполнения страницы: непустые страницы,
просрочку и повреждение проверяют изолированные автоматические fixtures.

`limit` — строка 1..100 без ведущих нулей, default 50. Если next_cursor не null,
следующий GET использует **тот же limit** и `cursor=<полученная строка>`.
Подпись связывает tenant/тип списка/limit; подмена, просрочка или неверная форма
даёт 400 INVALID_CURSOR. Курсор действует максимум 15 минут и не позже expiry
последней строки. Не сохраняйте его в общие логи/коллекции Postman. Дубли query
и неизвестные ключи запрещены, GET body запрещён; прочие маршруты не принимают
list query. Порядок UUID не означает хронологию, total/экспорта/фильтра содержимого
нет; удалённая пограничная строка не мешает продолжить keyset-пагинацию.

Операции не содержат provider/calendar/call refs, HMAC или payload. Аудит выдаёт
только случайный audit_id, UTC hour_start/expiry, nullable целые charged_minutes
и один из трёх outcome/null. Unknown не подменяется нулём/ERROR. Любая ошибка
проверки живого ciphertext/ключа — 503 DEPENDENCY_UNAVAILABLE без частичных items.
Операции читаются только при живой конфигурации, аудит — также после её стирания,
пока существует UUID-якорь и не истёк сам аудит. GET не продлевает сроки, не меняет
history/usage и не запускает dispatch/скрытую ротацию ключа.

## Быстрый отдельный PostgreSQL для ручного теста

Ниже команды для текущего Linux-окружения проекта, запуск **не root**. Они создают
новый private cluster с Unix socket без TCP, не читают рабочий `DATABASE_URL`,
не меняют имеющийся `.env`. Бинарные файлы PostgreSQL 16 должны быть установлены.
Если Node установлен через nvm, вместо указанного PATH используйте `nvm use`.

В **первом терминале**, из корня проекта:

```bash
cd backend
export PATH=/tmp/opencode/gloso-toolchain/node-v22.23.5-linux-x64/bin:/usr/lib/postgresql/16/bin:$PATH
umask 077
export GLOSO_MANUAL_DIR="$(mktemp -d /tmp/opencode/gloso-manual-XXXXXX)"
mkdir -m 700 "$GLOSO_MANUAL_DIR/socket"
initdb -D "$GLOSO_MANUAL_DIR/data" -U gloso_manual --auth-local=trust --auth-host=reject --no-locale --encoding=UTF8 >/dev/null
pg_ctl -D "$GLOSO_MANUAL_DIR/data" -l "$GLOSO_MANUAL_DIR/postgres.log" -o "-k '$GLOSO_MANUAL_DIR/socket' -p 55487 -c listen_addresses='' -c unix_socket_permissions=0700 -c log_statement=none -c log_min_error_statement=panic -c log_parameter_max_length_on_error=0" -w start
createdb -h "$GLOSO_MANUAL_DIR/socket" -p 55487 -U gloso_manual gloso_manual

export NODE_ENV=development PROVIDER_MODE=mock HTTP_HOST=127.0.0.1 HTTP_PORT=3000
export ADMIN_API_TOKEN="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
export LOCAL_KEYRING_JSON="$(node -e 'const {randomBytes}=require("node:crypto");process.stdout.write(JSON.stringify(Object.fromEntries(["audit","idempotency","slot","relay","cursor"].map(k=>[k,{write_key_id:"current",keys:[{id:"current",secret_hex:randomBytes(32).toString("hex")}]}]))))')"
export LOCAL_DATABASE_URL="$(node -e 'const u=new URL("postgresql://gloso_manual@127.0.0.1:55487/gloso_manual");u.searchParams.set("host",process.env.GLOSO_MANUAL_DIR+"/socket");process.stdout.write(u.toString())')"
export LOCAL_CONFIRM_DATABASE=gloso_manual
export MIGRATION_DATABASE_URL="$LOCAL_DATABASE_URL" MIGRATION_CONFIRM_DATABASE=gloso_manual
export LOCAL_ADMIN_API=enabled
export LOCAL_ADMIN_FIXTURES_JSON='{"profiles":{"voice":["mock"],"agent":["mock"],"calendar":["mock"],"sms":["mock"]},"resources":[{"kind":"VOICE","id":"+15005550006","profile":"mock","result":"VERIFIED_FOR_ASSIGNMENT"},{"kind":"AGENT","id":"mock-agent-demo","profile":"mock","result":"VERIFIED_FOR_ASSIGNMENT"}]}'

printf 'ADMIN_API_TOKEN=%s\nBASE_URL=http://127.0.0.1:%s\nGLOSO_MANUAL_DIR=%s\n' "$ADMIN_API_TOKEN" "$HTTP_PORT" "$GLOSO_MANUAL_DIR" > "$GLOSO_MANUAL_DIR/client.env"
printf 'Для второго терминала: source %s/client.env\n' "$GLOSO_MANUAL_DIR"

npm run db:migrate
npm run audit:key-register -- --key-id current
npm run build
npm start
```

Зависимости предполагаются установленными; при необходимости сначала
`npm ci --ignore-scripts`. Если порт 3000 занят, задайте другой **до** формирования
`client.env`. Миграция и регистрация выполняются явно, HTTP startup их не запускает.
Секреты генерируются заново и не печатаются командами; `client.env` имеет режим
600 внутри private каталога вне git. Не публикуйте его содержимое или keyring.

`trust` разрешён только на Unix socket в каталоге владельца с режимом 700; TCP
PostgreSQL закрыт. Это не рекомендация для обычной/боевой БД.

## Проверка curl / Postman

Во **втором терминале** выполните строку `source .../client.env`, напечатанную
первым терминалом. Переменные нужны curl в этом терминале; содержимое файла
не отправляйте в чат/логи. Для Node-команд нужен тот же Node 22 в PATH.
Чтобы Bearer не ушёл через настроенный системный proxy, перед curl выполните
`export NO_PROXY=127.0.0.1,localhost` и `export no_proxy="$NO_PROXY"`; в Postman
также исключите loopback из proxy routing.

### Создание и чтение

```bash
curl -sS "$BASE_URL/health/ready"
export CREATE_KEY="$(node -e 'process.stdout.write(Math.floor(Date.now()/1000)+":"+require("node:crypto").randomUUID())')"

curl -sS -i "$BASE_URL/admin/tenants" \
  -H "Authorization: Bearer $ADMIN_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $CREATE_KEY" \
  --data '{"display_name":"Demo workshop","mode":"RELAY","voice_phone":"+15005550006","voice_profile_ref":"mock","agent_ref":"mock-agent-demo","agent_profile_ref":"mock","employee_phone":"+15005550006","sms_profile_ref":"mock"}'
```

Ожидается `201 {"status":"CREATED","tenant_id":"..."}`. Скопируйте UUID:

```bash
export TENANT_ID=вставьте_полученный_UUID
curl -sS "$BASE_URL/admin/tenants/$TENANT_ID" -H "Authorization: Bearer $ADMIN_API_TOKEN"
```

В ответе `config_version:"0"`, закрытая неделя и пустой каталог. Повторите POST
с **тем же CREATE_KEY**: `200 CREATE_REPLAY` с прежним UUID. Даже другое валидное
название в теле не меняет прежние настройки. Не генерируйте новый ключ при потере
ответа: новый ключ означает отдельное создание и может дать RESOURCE_IN_USE.

### Пилот, пауза и конфликт версии

```bash
curl -sS "$BASE_URL/admin/tenants/$TENANT_ID/pilot/activate" \
  -H "Authorization: Bearer $ADMIN_API_TOKEN" -H 'Content-Type: application/json' \
  --data '{"expected_config_version":"0"}'

curl -sS -X PUT "$BASE_URL/admin/tenants/$TENANT_ID/admission" \
  -H "Authorization: Bearer $ADMIN_API_TOKEN" -H 'Content-Type: application/json' \
  --data '{"expected_config_version":"0","paused":true}'

curl -sS -i -X PUT "$BASE_URL/admin/tenants/$TENANT_ID/admission" \
  -H "Authorization: Bearer $ADMIN_API_TOKEN" -H 'Content-Type: application/json' \
  --data '{"expected_config_version":"0","paused":false}'

curl -sS -X PUT "$BASE_URL/admin/tenants/$TENANT_ID/admission" \
  -H "Authorization: Bearer $ADMIN_API_TOKEN" -H 'Content-Type: application/json' \
  --data '{"expected_config_version":"1","paused":false}'
```

Ожидается: ACTIVATED/40 минут/расход 0 → paused=true/version 1 →
409 CONFIG_VERSION_CONFLICT → paused=false/version 2. Активация не меняет config
version; её повтор даже с версией 0 возвращает ALREADY_ACTIVATED, прежние даты и
текущий расход. Никакой AI при этом не запускается и минуты сами не расходуются.

Для Postman: base URL `http://127.0.0.1:3000`, Bearer token из private `client.env`,
Body → raw JSON; те же методы/пути/тела. Токен не помещайте в URL/query или
синхронизируемую общую коллекцию. Примеры выше только с фиктивным тестовым номером.

### Настройки, каталог и расписание

После последовательности выше актуальна `config_version:"2"`. Если вы выполняли
другие запросы, сначала GET tenant и подставьте текущую версию; не вычисляйте её
вслепую. Ни один из запросов ниже не начинает новый пилот/AI или внешний dispatch.

```bash
curl -sS -X PATCH "$BASE_URL/admin/tenants/$TENANT_ID" \
  -H "Authorization: Bearer $ADMIN_API_TOKEN" -H 'Content-Type: application/json' \
  --data '{"expected_config_version":"2","changes":{"display_name":"Demo workshop updated","mode":"RELAY"}}'

curl -sS -X PUT "$BASE_URL/admin/tenants/$TENANT_ID/services" \
  -H "Authorization: Bearer $ADMIN_API_TOKEN" -H 'Content-Type: application/json' \
  --data '{"expected_config_version":"3","services":[{"id":null,"name":"Demo service","duration_minutes":45,"enabled":true}]}'

curl -sS -X PUT "$BASE_URL/admin/tenants/$TENANT_ID/schedule" \
  -H "Authorization: Bearer $ADMIN_API_TOKEN" -H 'Content-Type: application/json' \
  --data '{"expected_config_version":"4","schedule":{"schema_version":1,"weekly":{"1":[{"start":"08:00","end":"12:00"},{"start":"13:00","end":"17:00"}],"2":[],"3":[],"4":[],"5":[],"6":[{"start":"22:00","end":"24:00"}],"7":[]},"exceptions":[]},"minimum_lead_minutes":60,"horizon_days":14,"slot_step_minutes":30,"buffer_minutes":0,"close_on_public_holidays":true}'
```

Каждый ответ — полный TenantView. Ожидаются версии 3 → 4 → 5, server-generated
UUID услуги, перерыв 12:00–13:00 и допустимый конец 24:00. Повтор эквивалентной
настройки/расписания с **актуальной** версией — no-op без новой history/версии;
старый version даёт 409. Числа/booleans не передаются строками.

В замене каталога используйте возвращённые IDs для сохранённых услуг; id=null
каждый раз означает **новую** услугу. Пропущенные прежние IDs остаются disabled,
общий лимит 200 включает их. После потери PUT-ответа сначала GET/сопоставление
server IDs, а не новый version + повтор null: это могло бы создать ещё одну услугу.
Чужой/неизвестный ID даёт одинаковый SERVICE_NOT_FOUND; дубликат — DUPLICATE.

PATCH не принимает pause/pilot/usage/lifecycle/schedule: для pause есть admission,
для schedule — полная замена всех полей. Пары resource/profile меняются вместе;
нормализованный no-op не запускает verifier. Изменённая non-null привязка требует
явной synthetic approval. Calendar/principal не меняется при незавершённой BOOKING/
booking recovery; voice/agent — при неизвестном AI/call gate. Смена основного
режима разрешена и не сбрасывает recovery, не отменяет прежние внешние права.
В текущем HTTP нет средств создать живой AI/BOOKING; эти состояния проверяются
изолированными fixtures, не прямым редактированием вашей рабочей БД.

### Отрицательные проверки

- Без Bearer → 401; лишнее поле `client_name` → 400 с `$ / UNKNOWN_FIELDS`, без эха.
- Повтор JSON-ключа, неверный UTF-8, nesting >12 → 400 до use case.
- Необъявленный `mock-agent-other` → 409 RESOURCE_NOT_VERIFIED, без нового tenant.
- Новый partial tenant только с display_name/mode сохраняется, но activate →
  409 CONFIGURATION_INCOMPLETE; его первый POST также требует новый свежий key.
- Неверный Content-Type/сжатие → 415; body >512 KiB (activate/pause >2 KiB) → 413.
- Admin 60 запросов/минуту на процесс; 429 содержит Retry-After. Неверные credentials
  ограничены 30/минуту по socket IP; X-Forwarded-For не выбирает identity.
- DELETE/HEAD на `/admin/tenants/:id` → 405/Allow GET, PATCH; status/Tools → 404.
- Ночной/пересекающийся график, повтор exception date/ID услуги, partial schedule
  или неверная версия не меняют ни часть конфигурации, ни каталог/history.

## Границы mock и остановка

`LOCAL_ADMIN_FIXTURES_JSON` — явные вердикты **только синтетических** подготовленных
ресурсов. Необъявленное/неподходящее получает UNKNOWN; можно задать UNKNOWN или
UNAVAILABLE вместо VERIFIED_FOR_ASSIGNMENT. Допускается лишь `mock`/`mock_*` profile,
фиксированный тестовый номер, `mock-agent-*` и `mock-calendar-*@example.invalid`.
Ни один из них не подключается к реальному сервису.

Это не доказательство безопасного реального переиспользования и не полноценный
stateful mock провайдера. В текущей composition нет dispatch-capable адаптеров,
поэтому нет отложенных внешних эффектов. Перед их добавлением статический verifier
должен быть заменён контролируемым mock с историей/неизвестными исходами и состоянием,
переживающим рестарт backend. Live verifier/ресурсы/маршрут по-прежнему V-блокеры.

Для остановки: Ctrl+C в первом терминале, затем в терминале с GLOSO_MANUAL_DIR:

```bash
/usr/lib/postgresql/16/bin/pg_ctl -D "$GLOSO_MANUAL_DIR/data" -w stop
```

Cluster/секретный client.env остаются только в выделенном временном каталоге;
после остановки удалите именно свой каталог, когда тестовые данные больше не нужны.
Повторный запуск с тем же кластером требует сохранить исходный keyring; новые
секреты поверх существующего зашифрованного аудита не являются процедурой ротации.
