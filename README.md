# Gloso

Голосовой AI-ассистент для автосервисов в Польше. Принимает звонки, переадресованные при неответе или занятой линии, и создаёт запись в Google Calendar либо передаёт заявку сотруднику по SMS.

## Текущий статус

На 11.12.2026 backend реализует допуск к AI, учёт минут пилота, Calendar и Relay. Идут интеграционные проверки на тестовых стендах. **Production-запуск заблокирован, пилот с реальными обращениями не запущен.**

* **Звонки и Relay:** на Northflank проверены тестовые звонки через Twilio и ElevenLabs, учёт минут и отправка SMS с тестовыми данными. Для учёта берётся только подтверждённый участок звонка с подключённым AI. Приёмка всех сценариев звонков и отказов ещё открыта.
* **Calendar:** тестовые записи через Google Calendar API и сверка неизвестного результата проверены локально. Сквозная запись из голосового сценария на Northflank и поведение агента при неизвестном результате ещё проверяются.
* **До запуска:** открытые интеграционные и эксплуатационные проверки, включая сроки удаления и восстановление из резервных копий, перечислены в [трекере валидации](docs/trackers/track-backend-validation.md).
* **Юридические документы:** [`regulamin.html`](regulamin.html) и [`polityka-prywatnosci.html`](polityka-prywatnosci.html) обновлены как рабочие редакции бесплатного пилота. Оставшиеся проверки и согласования перед утверждением перечислены в [плане обновления](docs/trackers/plan-legal-documents-update.md).

## Возможности первого релиза

* **Режим Calendar:** проверка расписания мастерской (`Europe/Warsaw`, перерывы, исключения, польские госпраздники), расчёт слотов на полную длительность услуги и создание записи в одном Google Calendar автосервиса (подключение через Service Account).
* **Режим Relay:** передача заявки одному назначенному сотруднику по SMS без подтверждения визита. В Calendar применяется при недоступности календаря на чтении, неизвестной услуге/комплексе, отсутствии слотов, блокировке новых записей на время сверки (`RECOVERY_REQUIRED`) и при просьбах перенести или отменить визит. После попытки записи с неизвестным результатом то же обращение через Relay не дублируется.
* **Пилот и допуск:** бесплатный пилот активируется вручную. После 14 календарных дней или достижения порога в 40 минут AI новые разговоры не запускаются, а начатый разговор не прерывается по этой причине. Время округляется вверх отдельно по каждому разговору. Допуск проверяется до подключения AI, одновременно обслуживается один разговор на мастерскую; максимальная длительность разговора настраивается (по умолчанию 180 секунд). Пилот не переходит в подписку без явного согласия.
* **Данные в Gloso:** содержимое обращений, телефоны звонящих, данные визитов и тексты SMS обрабатываются в памяти сервера и не сохраняются в БД, логах или долговечных очередях Gloso. В БД хранятся конфигурация мастерской с контактом сотрудника, общий расход минут пилота, техническое состояние для допуска и сверки (до 7 дней) и зашифрованный аудит для подтверждения факта AI-разговора (до 30 дней, с точностью до часового интервала). Хранение у провайдеров, в календаре и полученных SMS рассматривается отдельно.
* **Управление и эксплуатация:** защищённый административный HTTP API без UI и технические оповещения администратору в Telegram (строго без PII).

Переносы/отмены с OTP, клиентские SMS, биллинг, OAuth и клиентский кабинет осознанно отложены за пределы первого релиза.

## Технологический стек

* **Backend:** Node.js 22 LTS, TypeScript (`strict`), Express, PostgreSQL 16+, Drizzle ORM, Zod — модульный монолит с портами и адаптерами.
* **Внешние сервисы:** Twilio (Programmable Voice и Programmable Messaging), ElevenLabs Conversational AI, Google Calendar API, Telegram (технические алерты).
* **Целевой хостинг:** Northflank (приложение) + Neon в ЕЭЗ (PostgreSQL).

## Структура репозитория

| Путь | Назначение |
| --- | --- |
| [`backend/`](backend/) | Исходный код серверной части (модульный монолит, миграции, тесты) |
| [`docs/`](docs/) | Техническая документация backend (см. навигацию ниже) |
| [`AGENTS.md`](AGENTS.md) | Обязательные правила, инварианты и границы для AI-агентов и разработчиков |
| [`landing_page_v2.html`](landing_page_v2.html) | Статический лендинг проекта (стили в [`src/input.css`](src/input.css)) |
| [`regulamin.html`](regulamin.html) | Рабочая редакция регламента бесплатного пилота и DPA |
| [`polityka-prywatnosci.html`](polityka-prywatnosci.html) | Рабочая редакция политики приватности |
| [`audio/`](audio/), [`img/`](img/), [`src/`](src/) | Статические медиа- и исходные файлы лендинга |

## Документация

Точка входа — [`docs/index-backend.md`](docs/index-backend.md). Рекомендуемый порядок чтения:

1. [`docs/concepts/concept-backend-overview.md`](docs/concepts/concept-backend-overview.md) — обзор объёма и ограничений.
2. [`docs/concepts/decision-backend.md`](docs/concepts/decision-backend.md) — реестр согласованных решений (`D-001`–`D-080`).
3. [`docs/specifications/spec-backend-architecture.md`](docs/specifications/spec-backend-architecture.md) — модули, порты и конкурентность.
4. [`docs/specifications/spec-scheduling-and-booking.md`](docs/specifications/spec-scheduling-and-booking.md) — расписание, слоты и протокол бронирования.
5. [`docs/specifications/spec-data-and-retention.md`](docs/specifications/spec-data-and-retention.md) — схема данных, аудит и ретенция.
6. [`docs/specifications/spec-calls-pilot-notifications.md`](docs/specifications/spec-calls-pilot-notifications.md) — звонки, пилот, SMS и Telegram.
7. [`docs/specifications/spec-http-api.md`](docs/specifications/spec-http-api.md) — нормализованные HTTP-контракты.
8. [`docs/specifications/spec-booking-recovery.md`](docs/specifications/spec-booking-recovery.md) — ручная и автоматическая сверка бронирований.
9. [`docs/specifications/spec-security-and-operations.md`](docs/specifications/spec-security-and-operations.md) — безопасность, секреты и эксплуатация.
10. [`docs/trackers/plan-backend-implementation.md`](docs/trackers/plan-backend-implementation.md) и [`docs/trackers/track-backend-validation.md`](docs/trackers/track-backend-validation.md) — план этапов, матрица приёмки (`A-01`–`A-35`) и блокеры провайдеров.
11. [`docs/trackers/track-backend-readiness.md`](docs/trackers/track-backend-readiness.md) — ревью готовности и оставшиеся задачи R-01–R-06; [`docs/specifications/spec-local-core-contracts.md`](docs/specifications/spec-local-core-contracts.md) — подготовленный инженерный базис.
12. [`docs/specifications/spec-call-operation-state.md`](docs/specifications/spec-call-operation-state.md) — контракт состояний и ограничений R-01/R-02, с результатом отдельной проверки SQL в PostgreSQL 16.15.
13. [`docs/specifications/spec-tenant-lifecycle.md`](docs/specifications/spec-tenant-lifecycle.md) — контракт R-04: конфигурация/UUID-якорь, конкурентные изменения и оффбординг; схема и ограниченная модель проверены отдельно.
14. [`docs/specifications/spec-http-dto.schema.json`](docs/specifications/spec-http-dto.schema.json) — JSON Schema входов/выходов и привязка к 18 маршрутам R-05; не готовый сервер/OpenAPI, semantic refinements обязательны по HTTP-спецификации.
15. [`docs/specifications/spec-audit-and-service-state.md`](docs/specifications/spec-audit-and-service-state.md) — R-06: шифрованный аудит/AAD/ротация, атомарные обновления, служебные admin/create/alert записи и сроки.
16. [`docs/specifications/spec-polish-holidays.md`](docs/specifications/spec-polish-holidays.md) — R-06: первичный источник, версия/границы польских праздников и проверяемые правила расчёта.
17. [`docs/trackers/track-backend-cross-review.md`](docs/trackers/track-backend-cross-review.md) — сквозное ревью R-01–R-06, исправленные стыки и граница готовности к локальной реализации.

> **Важно:** файлы [`docs/spec-legacy-architecture.md`](docs/spec-legacy-architecture.md), [`docs/spec-legacy-architecture-scheme.md`](docs/spec-legacy-architecture-scheme.md), [`docs/spec-legacy-database.md`](docs/spec-legacy-database.md) и [`docs/spec-legacy-project.md`](docs/spec-legacy-project.md) являются историческими материалами и не отражают актуальную архитектуру.

## Разработка и безопасность

* Правила работы над кодом и архитектурные инварианты собраны в [`AGENTS.md`](AGENTS.md).
* Запуск, тесты и отдельная команда миграций — [backend/README.md](backend/README.md). Миграции запускаются явно, не при старте HTTP; их проверяли на изолированных локальных БД и на тестовой Neon.
* Ключи API, токены, учётные данные Google/Twilio/Telegram и реальные данные обращений никогда не коммитятся в репозиторий.
