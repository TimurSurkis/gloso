# Локальный каркас backend Gloso

Статус на **29.11.2026**: toolchain, config/health, Drizzle-схема **14 таблиц**,
первая явная миграция и изолированные тесты. **Не Calendar/Relay/пилот и не production.**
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

## Явные локальные миграции

- `npm run db:generate` — offline SQL/snapshot по `schema.ts`, без credentials.
- `npm run db:check` — согласованность Drizzle snapshots, **не runtime-проверка БД**.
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
произвольный ручной ALTER** уже применённой схемы и не заменяет startup catalog
verification; runtime-проверка/retention cleanup — следующий шаг.

CLI выводит только fixed module/code, без URL/пароля/SQL/driver error/cause.
Успех повторного запуска означает проверенную историю, не business-readiness.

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
| `GET /health/ready` | **503 `{ready:false}`** |
| `/admin/*` | Отдельная Bearer auth boundary; после auth — 404, бизнес-маршрутов ещё нет |
| Tools/provider callbacks | Не зарегистрированы, 404; нет фиктивных записей/SMS/допусков |

Readiness намеренно false: схема/миграция готовы, но runtime catalog verification,
repositories и настоящей стартовой очистки ещё нет.
`StartupCoordinator` проверяет DB → schema → retention cleanup, ошибки и
shutdown в тестах; runtime **не подключает dummy-success checks**. DATABASE_URL
пока не читается сервером. SIGINT/SIGTERM закрывают HTTP с ограниченным ожиданием.
Остановка процесса не является доказательством отмены внешнего эффекта.

Ответы health/ошибок — no-store, без ETag/conditional 304/X-Powered-By/CORS.
Неподдержанные методы/query/GET body отклоняются. Нет request/body/SDK/SQL logging;
bootstrap log принимает только фиксированные module/code, не Error/context.
DTO/parser/rate limits R-05 для будущих business endpoints **ещё не реализованы**.

## Структура

- `src/main.ts`: composition/процесс без миграций и внешних вызовов.
- `src/config.ts`: Zod env projection, explicit mock/loopback, запрет production.
- `src/http/`: health transport и Admin-auth boundary.
- `src/shared/domain/`: общие доменные порты (пока Clock), без env/HTTP/SQL.
- `src/shared/application/`: startup barrier с внедряемыми checks.
- `src/infrastructure/`: закрытый bootstrap log и `database/` (schema/migration runner/config).
- `src/commands/db-migrate.ts`: отдельная explicit migration command, не HTTP startup.
- `drizzle/`: SQL, snapshot и journal первой миграции.
- `src/modules/{tenants,calls,access,scheduling,bookings,relay,notifications,audit}/`:
  границы пока обозначены README, бизнес-use cases ещё не написаны.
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

29.11.2026: **96 unit/HTTP/architecture/toolchain tests + 18 integration tests**,
typecheck/build, чистый npm ci, полный npm audit и audit --omit=dev — 0 известных
vulnerabilities на момент проверки. Это не A-01–A-35/V-приёмка целиком.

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

Далее — настоящие startup DB/schema/retention checks, затем Admin use cases.
Нет автомиграций при старте HTTP, live credentials, внешних Calendar/SMS/AI
запросов или развёртывания. Не запускать документарные SQL snippets на рабочей БД.
