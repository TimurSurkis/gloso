# Ревью готовности backend к разработке

Первичное ревью: **28 ноября 2026 г.** Обновлено: **30 ноября 2026 г.** Статус: R-01–R-06 и [сквозное ревью](track-backend-cross-review.md) завершены на проектном уровне; [локальный backend](../../backend/README.md)/toolchain, схема/миграция, DB/key startup, AuditCodec/crypto budget, maintenance, внутренние AI lifecycle/usage/audit и create tenant/activate/pause подготовлены (разделы 13–18). Общий этап 0 **не закрыт** из-за live-проверок. Источник продуктовых требований — [D-001–D-080](../concepts/decision-backend.md). D-080 выбирает Twilio для времени только AI-участка; это не подтверждение способности реального маршрута выделить такой участок и не готовность пилота.

## 1. Вывод и границы проверки

Актуальное продолжение реализации — раздел 21: девять opt-in локальных Admin
операций доступны для ручного тестирования, не для live-пилота.

Объём первого релиза определён достаточно, чтобы не продолжать общее продуктовое интервью. Однако прежние спецификации описывают ряд критических механизмов только на уровне принципов. Наличие сценария в A-01–A-35 не заменяет контракт его реализации.

Исходное ревью охватило семь актуальных спецификаций, обзор, реестр решений, план, трекеры и README; затем добавлены инженерный базис и контракт R-01/R-02. Исторические `spec-legacy-*` не использовались. **На момент исходного ревью** backend был пуст, зависимости/приложение не устанавливались и не запускались; начало каркаса описано отдельно в разделе 13. Проверка документированного SQL-фрагмента — раздел 7. Юридические HTML и промпты не изменялись. Публичная документация читалась без обращения к аккаунтам, реальным звонкам, SMS или календарям.

Для локального каркаса подготовлен [инженерный базис](../specifications/spec-local-core-contracts.md): версии, границы портов, ошибки, порядок валидации и требования к тестовым адаптерам. Для R-01/R-02 подготовлен [контракт состояний](../specifications/spec-call-operation-state.md) с SQL-ограничениями. Это инженерные контракты, не новые решения владельца. Реализацию бизнес-протоколов нельзя объявлять готовой до реализации/испытаний; закрытие проектного замечания не означает пройденную приёмку. Первоначальные разделы ниже — история document-first, текущая реализация каркаса — раздел 13.

## 2. Оставшиеся блокеры полного локального ядра

Исходно выделены **шесть инженерных задач**, не шесть новых вопросов владельцу. **R-01/R-02 закрыты на уровне документированного локального контракта и SQL-фрагмента**: [состояния/транзакции/ограничения и протокол проверки](../specifications/spec-call-operation-state.md#10-результат-проверки-sql-фрагмента). **R-03–R-06 конкретизированы и проверены на том же проектном уровне**: [booking gate/доказательства/DTO](../specifications/spec-booking-recovery.md), [конфигурация/lifecycle/стирание](../specifications/spec-tenant-lifecycle.md), [HTTP DTO/семантика](../specifications/spec-http-api.md), [машинные схемы](../specifications/spec-http-dto.schema.json), [аудит/служебное состояние](../specifications/spec-audit-and-service-state.md) и [праздники](../specifications/spec-polish-holidays.md). Application/integration-приёмка ещё не выполнялась. Ниже сохранён исходный состав замечаний; сквозное проектное ревью завершено 29.11.2026, см. раздел 12.

| ID | Недостаток текущего проекта | Что нужно зафиксировать до реализации соответствующего механизма | Проверка |
| --- | --- | --- | --- |
| R-01 | `call_sessions` описывает активность, учёт и единственную операцию без точной машины состояний. D-079 допускает известный конец при неизвестной длительности; не описаны бюджет следующего допуска и очистка такой сессии через 7 дней | Раздельные состояния подключения/завершения, списания и обработки обращения; атомарная последовательность допуска; поведение незавершённого учёта на следующем допуске и перед удалением ссылок. Нельзя молча считать неизвестное нулём или бессрочно хранить call ID | A-04, A-08–A-10, A-29; конец известен, длительность неизвестна; рестарт; истечение 7 дней |
| R-02 | Таблица `operations` и tenant booking gate сами по себе не запрещают конкурентные Calendar/Relay одного звонка | Точная схема PK/FK/UNIQUE/CHECK и единое владение логической операцией разговора. Неизвестный Calendar или SMS блокирует другое действие того же разговора; известный отказ допускает только предусмотренную новую попытку. `BOOKING_SMS` не считается второй независимой заявкой | A-15–A-23, A-25; Calendar/Relay и два Relay одновременно из двух процессов |
| R-03 | `owner_version` защищает запись в PostgreSQL, но не отменяет HTTP старого worker и не является fencing token Google | Машина переходов gate/operation, правила запуска единственного внешнего вызова и его сверки, точные тела `recovery/check` и `recovery/resolve`, допустимые доказательства каждого исхода. После удаления исходных ссылок — запрет без слепого reset, а не обещание восстановить ID | A-17–A-20, A-29; пауза старого worker до insert и его позднее возобновление; устаревший resolve |
| R-04 | Для конфигурации нет полного контракта очистки и конкурентных изменений: `Calendar ID обязателен в CALENDAR` конфликтует с пустым UUID-якорем, а blanket-запрет изменения конфигурации может нарушить D-071/D-072 | Nullable-поля якоря и lifecycle, схема JSONB расписания, индексы привязок, правила обновления каталога и фиксирования исходных ресурсов. Отдельно — реализация деактивации/стирания без каскадного удаления аудита, без добавления неутверждённого публичного endpoint | A-01, A-05, A-20, A-30; переключение режима на BUSY/RECOVERY_REQUIRED; оффбординг с незавершённой операцией |
| R-05 | API перечисляет маршруты и статусы, но не полные DTO; Relay API не задаёт явную семантику причин D-070/D-064; отсутствуют ограничения объёма и правила повторного результата с изменёнными аргументами | Строгие входы/выходы каждого маршрута, allowlist причин Relay и уведомления сотруднику, пагинация, лимиты и ошибки по полям; повторы возвращают только прежний технический исход, не связывают его с новым временем/контактом | A-14–A-16, A-20, A-24–A-26; полный список недостающих полей; неизвестная/чужая услуга; изменённый запрос после успеха |
| R-06 | Не определены до конца связь с аудитом и её удаление, позднее подтверждение, поля/сроки административных действий и дедупликации Telegram; не выбран проверенный набор праздников | Полная схема шифрования/AAD/ротации, транзакционное обновление учёта и аудита, окно поздних обновлений без воскрешения удалённых строк; явные схемы безопасных служебных записей; источник и версия польских праздников | A-02, A-11–A-13, A-27–A-31; пересечение UTC-часа; потеря/поздний end; очистка при нескольких процессах |

Актуальный вывод после сквозного прохода 29.11.2026 — [протокол/граница готовности](track-backend-cross-review.md). Каркас/toolchain, схема/миграция, startup DB/schema/key/cleanup, AuditCodec/budget, periodic maintenance и внутренний атомарный AI lifecycle/usage/audit подготовлены (раздел 17); следующий шаг — оставшиеся repositories/use cases, Admin API и admission. R-03/R-04 не заявляют внешнего fencing: локальный UNIQUE/CAS и удаление конфигурации не отменяют старый HTTP и не разрешают безопасное переиспользование ресурса.

Если инженерная задача обнаружит необходимость изменить принятое требование, тогда задаётся один конкретный вопрос владельцу. До этого решения не подменяются реализационными догадками.

## 3. Что установлено по публичным контрактам

Все источники прочитаны **28.11.2026**. «Документировано» означает наличие в публичной документации, а не успешный тест аккаунта. Эти результаты не отмечают V-01–V-09 выполненными целиком.

После выбора D-080 исследованные методы ElevenLabs ниже остаются историей проверки, но не кандидатами на реализацию учёта времени: целевой путь — проверенный AI-участок Twilio. Локальное ядро использует mock этого технического контракта; требование получать время из ElevenLabs не является блокером его разработки.

| Проверка | Документированный факт и источник | Последствие для проекта / что ещё не доказано |
| --- | --- | --- |
| Допуск до AI | [Twilio TwiML](https://www.twilio.com/docs/voice/twiml): входящий webhook получает инструкции до дальнейшего соединения. [ElevenLabs register-call](https://elevenlabs.io/docs/api-reference/integrations/twilio/register-call): API возвращает TwiML для подключения | Есть кандидат маршрута `Twilio → проверка backend → register-call → TwiML`. Не доказаны момент начала AI/тарификации, корреляция, повтор регистрации и поведение при потере ответа. Нативный импорт номера [перенастраивает Twilio автоматически](https://elevenlabs.io/docs/agents-platform/phone-numbers/twilio-integration), поэтому нельзя считать его безопасным обходным вариантом |
| Независимый отказ | [Twilio connection overrides](https://www.twilio.com/docs/usage/webhooks/webhooks-connection-overrides) описывает fallback, настройки retry и жёсткий предел 15 секунд для call-related HTTP. TwiML поддерживает `Play` и `Hangup` | Резервный маршрут должен жить независимо от Gloso. Его конкретная конфигурация и реальные отказы backend/БД ещё испытываются; локальный endpoint отказа сам по себе недостаточен |
| Подпись Twilio | [Security](https://www.twilio.com/docs/usage/security): `X-Twilio-Signature`, HMAC-SHA1, полный внешний URL и параметры; для JSON — отдельная проверка body. Рекомендуется SDK | Полный набор параметров нужен в памяти до проверки, allowlist применяется после неё. Нельзя доверять произвольным forwarded headers. Подпись не является доказательством свежести; replay/состояние проверяются отдельно. `I-Twilio-Idempotency-Token` для webhook retry не доказывает идемпотентность отправки SMS |
| Завершение и длительность AI | [Conversation details](https://elevenlabs.io/docs/api-reference/conversations/get) включает обязательное поле `transcript`. [Post-call webhooks](https://elevenlabs.io/docs/agents-platform/workflows/post-call-webhooks) передают транскрипцию либо аудио; событие failure не заменяет успешное завершение | Полный GET и обычные post-call webhooks **не подходят** для обработки живых разговоров Gloso по D-006. Отбрасывание транскрипции после получения не решает проблему. Запросы к этим методам на реальных данных не выполнялись |
| Исследованный, но не выбранный путь сверки | [List conversations](https://elevenlabs.io/docs/api-reference/conversations/list): есть `agent_id`, `conversation_id`, `status`, `start_time_unix_secs`, `call_duration_secs`, пагинация и `summary_mode=exclude`; транскрипция в схеме списка не указана | До D-080 рассматривался как кандидат polling, но в summary-модели также есть необязательные поля содержания, включая `call_summary_title`; metadata-only контракт не доказан. После D-080 этот путь не выбирается для учёта времени, проверка его пригодности для этой задачи не требуется |
| Максимум разговора | Схема [register-call](https://elevenlabs.io/docs/api-reference/integrations/twilio/register-call) содержит `conversation_config_override.conversation.max_duration_seconds` | Есть документированный параметр для 180 секунд, но его разрешённость настройками агента, момент отсчёта и выполнение на реальном маршруте ещё проверяются. Поля промпта не изменяются |
| Calendar: занятость | [freeBusy.query](https://developers.google.com/workspace/calendar/api/v3/reference/freebusy/query) возвращает полуоткрытые busy-интервалы и ошибки отдельно по календарям | HTTP 200 с `calendars[id].errors` — не пустой свободный календарь. Для ненулевого буфера читать расширенный диапазон; поведение ручных/целодневных/повторяющихся событий ещё тестировать |
| Calendar: стабильный ID | [events.insert](https://developers.google.com/workspace/calendar/api/v3/reference/events/insert): пользовательский ID, алфавит `[0-9a-v]`, длина 5–1024, уникальность в календаре, `extendedProperties.private`; отдельно предупреждается, что коллизии ID могут не обнаруживаться при создании | Случайный UUID без дефисов совместим по алфавиту. Стабильный ID полезен для сверки, но не даёт права заявлять строгую exactly-once гарантию или слепо повторять insert. Автоповторы изменяющих SDK-вызовов требуют контроля |
| Calendar: исход операции | [events.get](https://developers.google.com/workspace/calendar/api/v3/reference/events/get), [errors](https://developers.google.com/workspace/calendar/api/guides/errors): 404 возможен и при отсутствии доступа, 409 duplicate означает существование ID | Ни 404, ни 409 не являются конфликтом свободного слота. При сверке проверять исходный календарь, ID и маркер операции; отсутствие не доказывает прекращения старого insert. [Partial response](https://developers.google.com/workspace/calendar/api/guides/performance) позволяет запросить только нужные технические поля |
| SMS: принятие и доставка | [Messages resource](https://www.twilio.com/docs/messaging/api/message-resource): `accepted`/`queued` отличаются от `delivered`; status callback, Message SID, `From` или `MessagingServiceSid`, Body до 1600 символов | `SmsPort` различает принятие, доказанный отказ и неизвестный исход. Нельзя превращать поздний `undelivered` в разрешение послать заявку заново. Документированная на прочитанной странице идемпотентность повторного POST не установлена |
| SMS в Польше | [Poland SMS guidelines](https://www.twilio.com/en-us/guidelines/pl/sms): поддержка alpha sender, особенности замены numeric sender, сегментация и ограничения доставки | Утверждение «обязательно зарегистрировать alpha sender» не подтверждено: страница указывает поддержку dynamic alpha без preregistration. Доступность конкретного отправителя/номера/аккаунта и расходы всё ещё требуют проверки. Не приравнивать контакт звонящего любого E.164 к SMS-получателю: SMS получает сотрудник |
| Backup и сигналы | [Neon branching](https://neon.com/docs/introduction/branching) описывает восстановление из истории; [Telegram Bot API](https://core.telegram.org/bots/api) использует токен в URL и отдаёт созданное сообщение | SQL DELETE не доказывает удаление из history/backup. Нельзя клонировать production-данные в тесты по умолчанию. Telegram URL и возвращённый текст исключить из HTTP-логов. Тарифы/регионы/политика физического удаления и настройка Northflank в этом ревью не подтверждались |

Неудачные попытки получения источников не засчитываются как проверки: URL Twilio `/docs/phone-numbers/regulatory/pl/local` вернул 404; запрос к gov.pl `/web/rodzina/dni-wolne-od-pracy` вернул главную страницу вместо списка праздников. Набор праздников и regulatory bundle пока не подтверждены этими ссылками.

## 4. Блокеры интеграций и пилота, не каркаса

| Группа | Что остаётся | Трекер |
| --- | --- | --- |
| Реальная телефония | Допуск до фактического AI, независимый fallback, отсутствие петель, польский номер, предел 180 секунд и trusted tool binding | V-01–V-03, V-09 |
| Metadata-only учёт | По D-080 — проверенный способ связать допуск с Twilio AI-участком и получить только его окончательную длительность/границы, без ожидания, сообщений телефонии, транскрипции/аудио. Не приравнивать произвольную call leg/Media Stream всему AI-времени | V-02, V-03, V-06 |
| Реальный Calendar | Права Service Account, busy-особенности, принадлежность event и безопасные границы восстановления. Нет обещания атомарности относительно ручной записи | V-04 |
| Реальный Relay | Выделенный SMS-получатель/отправитель, безопасная классификация отказов, отсутствие слепого повтора и реальная сегментация | V-05, V-09 |
| Эксплуатация и право | Northflank/Neon, TLS/секреты/независимый мониторинг, строгая ретенция и backup restore, внешние регионы/DPA и актуальные юридические документы | V-06–V-08 |

## 5. Критерий завершения этапа 0

1. R-01–R-06 закрыты ссылками на точные инженерные контракты, а не отметкой «обсудили».
2. Для каждого неизвестного внешнего поведения есть безопасный результат порта и тестовый сценарий; mock не обещает больше, чем проверено у провайдера.
3. Повторное ревью схемы/API/ретенции не находит расхождений с D-001–D-080.
4. Проверки реальными аккаунтами остаются отдельным барьером этапов 3–4. Нет требования пройти весь живой пилот до начала локального кода.

Сквозное ревью завершено 29.11.2026 (раздел 12). Следующий локальный этап — каркас/toolchain с mock-портами; повторное интервью по уже принятым D-076–D-080 не требуется. Реальные интеграции/пилот остаются отдельным барьером.

## 6. Проверка самого пакета документов

28.11.2026 выполнены локальные проверки без запуска backend:

- 16 актуальных Markdown-файлов, 98 относительных ссылок (включая ссылки на разделы) — целевые файлы/разделы существуют (повторная проверка после D-080).
- Два JSON-примера HTTP-спецификации разбираются стандартным JSON-парсером.
- D-001–D-080 и A-01–A-35 присутствуют ровно по одному разу в соответствующих реестрах (проверка повторена после добавления D-080).
- Арифметика трёх примеров D-080 проверена отдельно: время до AI не входит в расход; 60 секунд до AI + 61 секунда AI дают 2 минуты, 61 секунда до AI + 60 секунд AI — 1, телефонное сообщение без AI — 0. Это не испытание реальных событий Twilio.
- Два примера окончания пилота в [базисе](../specifications/spec-local-core-contracts.md#7-тестовый-режим-и-проверяемые-гарантии) проверены через Python `zoneinfo` для `Europe/Warsaw`: весенний сдвиг и выбор позднего осеннего момента дают указанные результаты. Это проверка примеров, не тест будущей реализации на Luxon/Node.
- `git diff --check` — без ошибок пробелов/формата патча.

Unit/integration/E2E backend, установка зависимостей приложения, реальные аккаунты и проверка отсутствия PII у работающего приложения ещё не выполнялись.

## 7. Проверка контракта R-01/R-02

28.11.2026 подготовлен [контракт состояний, транзакций и SQL-ограничений](../specifications/spec-call-operation-state.md). SQL-блок выполнен в отдельном временном PostgreSQL **16.15** с Unix socket и пустыми FK-якорями; рабочий `DATABASE_URL` не использовался. Сервер после проверки остановлен, временный кластер удалён.

Пройдены **30 SQL-проверок**, включая частичные UNIQUE для допуска/первичной операции, composite FK для tenant/call/родителя, CHECK неизвестного/нулевого расхода, срок операционной цепочки, запрет повторного уведомления, атомарный паттерн однократного списания и очистку ссылок с сохранением минимальных флагов запрета. Подробный перечень и границы доказательства — [протокол](../specifications/spec-call-operation-state.md#10-результат-проверки-sql-фрагмента).

Это подтверждает работоспособность документированного SQL-фрагмента и конкретизирует R-01/R-02 для локальной реализации. Не подтверждены пока: весь application-протокол, конкуренция двух backend-процессов, полная Drizzle-миграция, внешнее fencing/resolve, работа реальных Twilio/Calendar и эксплуатационные гарантии ретенции. Соответствующие A-/V-сценарии не отмечаются выполненными.

После включения контракта повторно проверены 17 актуальных Markdown-файлов, 118 относительных ссылок/якорей, два JSON-примера, нумерация D-001–D-080/A-01–A-35 и ранее согласованные примеры AI-времени/DST. `git diff --check` проходит. Числа раздела 6 относятся к предыдущей проверке до добавления этого контракта.

## 8. Проверка контракта R-03

28.11.2026 дополнен [контракт восстановления](../specifications/spec-booking-recovery.md): схема booking_gates/последней booking_recovery_checks, непередаваемая авторизация единственного insert, отзыв PREPARED, обработка позднего ответа, строгие check/resolve DTO и неизбежный безопасный запрет после удаления ссылок. Admin boolean/404 не подменяют доказательство отсутствия эффекта.

Совместная проверка в отдельном временном PostgreSQL 16.15 прошла **60 SQL-сценариев** (30 прежних + 30 R-03). Конечная модель — **61 состояние / 144 перехода**, включая старый worker и отложенный эффект; инварианты единственного dispatch и запрета преждевременного освобождения выполнены в границах модели. Рабочая БД и провайдеры не использовались. Подробности/ограничения — [протокол](../specifications/spec-booking-recovery.md#13-документарная-проверка).

Это не G-/A-/V-приёмка и не доказательство реальной возможности отрицательного resolve Google после timeout. Пока подтверждённого способа нет, live-порт оставляет UNKNOWN; после истечения ссылок нет слепого reset. На момент завершения проверки R-03 оставались R-04–R-06 и итоговое сквозное ревью; актуальное продолжение — раздел 9, этап 0 остаётся открытым.

После синхронизации R-03 проверены 17 актуальных Markdown-файлов, 133 относительных ссылки/якоря, два JSON-блока, баланс code fences и нумерация D-/A-/G-сценариев. `git diff --check` проходит. Это проверка документации, не DTO-тесты приложения.

## 9. Проверка контракта R-04

28.11.2026 добавлен [контракт конфигурации/lifecycle](../specifications/spec-tenant-lifecycle.md): tenants(id) отдельно от tenant_config, полнота допуска отдельно от сохранения настроек, канонические unique bindings, строгая схема расписания/каталога, version-CAS и разрешённые конкурентные изменения. Внутренний OFFBOARDING запрещает новые намерения/авторизации, не отменяет уже AUTHORIZED запрос, не продлевает исходные окна и очищает конфигурацию до 14 дней, сохраняя только якорь неистёкшего аудита.

Совместная схема R-01–R-04 прошла **32 новые SQL-проверки** в отдельном временном PostgreSQL 16.15; **20 Python-фикстур** проверили контракт расписания. Подробности и ограничения — [протокол](../specifications/spec-tenant-lifecycle.md#9-документарная-проверка). Это не тесты Zod/backend, не шифрованный аудит и не доказательство физического удаления/живого переиспользования ресурсов.

Безопасное назначение ресурса отделено портом ResourceAssignmentVerifier; UNKNOWN/UNAVAILABLE не разрешают назначение. Его реальный контракт и отвязка ресурсов/остаточные эффекты остаются V-02/V-04/V-06/V-07, а не заменяются SQL uniqueness. На момент проверки R-04 оставались R-05/R-06 и итоговое сквозное ревью; актуальное продолжение — раздел 10. A-/V-приёмка не выполнена, этап 0 открыт.

Повторная проверка пакета после R-04: 18 актуальных Markdown-файлов, 163 относительные ссылки/якоря, три JSON-блока, баланс code fences и нумерация D-/A-/G-/T-сценариев; прежние три примера AI-времени и два DST-примера также проходят. Повторно прошли 60 прежних SQL-проверок R-01–R-03 и модель 61 состояния/144 переходов; это отдельные ограниченные инструменты ревью, не интеграционные тесты backend. `git diff --check` проходит.

## 10. Проверка контракта R-05

28.11.2026 завершён локальный [HTTP-контракт R-05](../specifications/spec-http-api.md) и [JSON Schema library](../specifications/spec-http-dto.schema.json): 18 method/path, полные request/query/success/error projections, expected_config_version, причины Relay с серверным stateless основанием, отдельный OPERATION_REPLAY без подтверждения изменённых аргументов, ограниченная keyset-пагинация и транспортные предохранители. Нет новых публичных endpoints/автоматических переносов/отмен/OTP/платежей.

Проверены **84 определения / 162 локальных `$ref`**, пройдены **274 schema-фикстуры и 160 проверок ограниченных моделей**, включая 126 комбинаций отсутствующих обязательных полей. Временный валидатор явно включает date/date-time/int64 formats; один `format` без реальной проверки недостаточен. Подробные границы — [протокол](../specifications/spec-http-api.md#14-документарная-проверка-r-05). Это не Express/Zod/API server, не SQL-реализация нового служебного ledger и не H-/A-/V-приёмка.

Открыт R-06, включая явно описанные storage/retention/transaction obligations create-idempotency R-05; затем сквозная проверка всех контрактов и честное завершение этапа 0. Тесты backend/реальные провайдеры не запускались, коммит этого продолжения не создавался.

Повторная проверка пакета после R-05: 18 актуальных Markdown-файлов, 192 относительные ссылки/якоря, три JSON-блока плюс отдельная schema library, нумерация D-/A-/G-/T-/H-сценариев и прежние AI/DST-примеры — без ошибок. Повторно прошли 60 прежних SQL-проверок, 32 проверки конфигурационной схемы/20 фикстур расписания и модель 61 состояния/144 переходов. `git diff --check` проходит; это регрессия документированных фрагментов, не приложения.

## 11. Проверка контракта R-06

28.11.2026 подготовлены [полный encrypted audit/AAD/ротация и служебное состояние](../specifications/spec-audit-and-service-state.md), [источник/правила/версия польских праздников](../specifications/spec-polish-holidays.md). Audit plaintext — фиксированные 6 bytes, AES-256-GCM/AAD привязывает строку/час/expiry/revision; NONE/LINKED/DETACHED исключают воскрешение после удаления. Явно заданы admin_actions, create-key tombstone, технические alert без PII/связи с аудитом, монотонные pilot flags и непередаваемый одноразовый Telegram dispatch. Ротация idempotency не создаёт новые операции, crypto-budget ограничен по всем процессам.

Полная совместная DDL R-01–R-06 выполнена в отдельном временном PostgreSQL 16.15: **41 SQL-фикстура, 41 crypto-фикстура, 83 проверки праздников, 19 проверок ограниченных моделей**. Включены два SQL-клиента для create-key UNIQUE race/rollback draft, atomic rollback usage при SQL failure, GCM known-answer/AAD tampering/rewrap и сравнение computus с независимым алгоритмом. [Подробный протокол/границы](../specifications/spec-audit-and-service-state.md#9-документарная-проверка-r-06). Не Express/Drizzle/backend, не U-/A-/V-приёмка.

Источником праздников служит **сводный Dz.U. 2025 poz. 296**, а не исторический HTML закона 1951 года; 24 декабря включено с 2025. Набор pl-statutory-2025-296-r1 поддерживает проверенное инженерное окно 2025–2028, unknown необходимый год/набор даёт технический отказ, не NO_SLOTS/Relay. Будущие поправки/специальные выходные требуют повторного source review.

Открыто отдельное сквозное ревью. Этап 0 и его общий checkbox не закрыты. Особо сохраняются production-блокеры физической ретенции/backup и disaster recovery: восстановленная БД может отставать от внешнего эффекта, startup cleanup не разрешает replay Calendar/Telegram/usage. Новые backend-файлы, зависимости приложения, реальные звонки/SMS/Calendar и коммиты не создавались.

Регрессия после R-06: 20 актуальных Markdown-файлов, 241 относительная ссылка/якорь, три JSON-примера и отдельная schema library, баланс fences и нумерация D-/A-/G-/T-/H-/U-сценариев проверены. Повторно прошли прежние 60 SQL cases, 32 SQL/20 schedule fixtures, recovery model 61 states/144 transitions, HTTP 274 schema/160 model checks и прежние AI/DST-примеры. `git diff --check` без ошибок. Это структурная/ограниченная регрессия документов, **не заменяет** предстоящее независимое сквозное семантическое ревью и приложение.

## 12. Сквозное ревью и локальная граница готовности

29.11.2026 завершён [сквозной документарный проход](track-backend-cross-review.md): исправлены C-01–C-07 (матрица persisted/HTTP outcomes, DST working intervals, SMS attempt identity, coarse AI final comparison, tenant/process readiness, holiday rollout и restore suppression). Пройдены **652 schema matrix cases, 109 SQL checks, 19 IANA fixtures, 30 bounded protocol checks**. Прежние R-01–R-06 инструменты повторно проходят. Это последовательное ревью текущим агентом, не внешний независимый аудит/реализация.

Локальный инженерный базис готов к каркасу с mock-портами; нет необходимости придумывать новые бизнес-протоколы при кодировании. До первой миграции — полный manifest/types/lockfile/container digest и совместная сборка/typecheck. Общий этап 0 и V-проверки не помечаются целиком завершёнными: выбранный live маршрут, физическая ретенция/backup/DR и юридическое соответствие не доказаны. Backend/миграции/зависимости приложения и новый коммит этим проходом не создавались.

## 13. Начало локального каркаса и toolchain

29.11.2026 по продолжению плана создан [backend-каркас](../../backend/README.md): Node 22.23.5/npm 10.9.9 отдельно от системного Node 24, strict TS/ESM, pinned manifest/types/lockfile, проверенные Node/PostgreSQL OCI index digests. Официальный Node archive SHA-256 проверен; контейнеры не запускались. `npm ci --ignore-scripts` воспроизводится, typecheck/build проходят.

Реализованы explicit local/mock/loopback config с Zod, безусловный запрет production, закрытый bootstrap log, health HTTP transport с no-store/без ETag/conditional 304 и отдельная Admin Bearer boundary. StartupCoordinator имеет проверяемый порядок DB→schema→cleanup, но runtime **не подключает фиктивные checks**: readiness 503/false, DATABASE_URL не читается. Восемь module boundaries пока обозначены README; resolver/моки провайдеров/use cases/ORM-схема ещё не реализованы.

Пройдены **65 committed unit/HTTP/architecture/toolchain tests и 2 integration tests**. Новые PostgreSQL clusters создаются helper без URL аргумента, на отдельных Unix sockets без TCP; рабочие DATABASE_URL/PG* намеренно подменены непригодными sentinel-значениями и не используются. Проверены pg/Drizzle transaction commit/rollback и остановка/удаление своего кластера при тестовой ошибке. После выполнения временных test clusters не осталось. Это не миграция приложения/сверка R-01–R-06 из backend и не межпроцессная A-приёмка.

Скомпилированный процесс отдельно прошёл smoke: live=200, ready=503, SIGTERM exit=0, только fixed module/code в логах. Реальный entrypoint при NODE_ENV=production либо ошибочных секретах закрыт до listen, без эха окружения; это частичная проверка защит, не весь A-32 с будущими адаптерами/test headers.

Отклонения toolchain документированы явно: `skipLibCheck=true` для ошибочных чужих Drizzle declarations без ослабления strict нашего кода; узкий override esbuild 0.25.12 только в esbuild-kit закрывает обнаруженную dev-зависимость, CLI/CommonJS/ESM transforms проверены. Полный npm audit и audit --omit=dev: **0 известных vulnerabilities** на дату проверки; deprecated loader warnings остаются. Это не security-аудит.

Далее: Drizzle schema/явная миграция по утверждённым контрактам, запуск только в изолированной test DB, настоящие schema/retention startup checks и application use cases. A-/V-сценарии не отмечены выполненными, реальные Calendar/Twilio/ElevenLabs/SMS/Telegram не подключены, юридические HTML/промпты не изменялись. Новый коммит не создавался.

Проверка пакета после каркаса: 30 актуальных Markdown-файлов (включая backend README/module boundaries), 273 относительные ссылки/якоря, три JSON-примера, manifest/lock/config JSON и нумерация D-/A-/G-/T-/H-/U-/C-/S-сценариев без ошибок. `git diff --check` проходит. Системный Node 24 не заменялся; тесты/сборка запускались отдельным Node 22 из `/tmp/opencode`.

## 14. Drizzle-схема и первая явная миграция

Продолжение 29.11.2026: `backend/src/infrastructure/database/schema.ts` содержит **14 таблиц/144 колонки** R-01–R-06. Offline `drizzle-kit generate` создал `backend/drizzle/0000_local_core.sql`, snapshot и journal; повторная генерация не находит изменений, `db:check` проходит. Тип bigint сохранён как JS bigint, defaults заданы SQL `0` из-за ошибки JSON-сериализации bigint в Kit; phone regex `[+]` сохраняет буквальный плюс без потери при template escaping.

Отдельная команда `db:migrate` использует Drizzle-generated SQL/loader/transaction, выделенный Client и transaction advisory lock в two-int namespace, не совпадающем с tenant locks. Проверяется **каждая** строка history по SHA-256 SQL и journal timestamp, а не только последняя дата. Pending DDL/metadata фиксируются одним commit; failure откатывает их вместе, допустимые serial gaps не считаются потерей history. Stock migrator с собственной session transaction не вложен в этот протокол. Чужая/изменённая история не исправляется автоматически; ручной schema drift этим механизмом не проверяется и остаётся задачей startup catalog verification.

CLI разрешён только с явными development/test + mock, dedicated `MIGRATION_DATABASE_URL` и точным `MIGRATION_CONFIRM_DATABASE`, numeric loopback либо явно заданным Unix socket. Remote/DNS/system DB/production и произвольные URL query запрещены, рабочий DATABASE_URL не читается; PG* удаляются только из окружения отдельного CLI-процесса. Все ошибки наружу — fixed module/code без SQL/params/driver cause/секрета. Подтверждение имени — защита от случайной цели, не доказательство отсутствия ценных данных; постоянная/рабочая БД в этой работе не использовалась.

На изолированных новых PostgreSQL 16.15 проверены apply/reapply с сохранением данных, два одновременно ожидающих advisory lock **CLI-процесса**, rollback начальной/upgrade миграций и повтор после ошибки, edited SQL/повреждённый полный hash-history. Отдельно исполняются без изменения все нормативные DDL-блоки R-04 → R-06 audit → R-01/R-02 → R-03 → R-06 additions в reference schema. Сравниваются catalog columns/types/defaults/NULL, CHECK/PK/UNIQUE/composite FK/delete policies и индексы/predicates, без generated names (эквивалентное написание буквального плюс-regex нормализуется).

Data-тесты через pg и Drizzle сверяют SQLSTATE для binding/config/service/сроков, partial UNIQUE одного AI/первичной операции/дочернего SMS, tenant/call/expiry FK, null/zero usage, outcome/dispatch/evidence matrix, минимального recovery без автоматического reset, формы аудита/nonce/crypto-budget и служебных allowlists/tombstones/TTL. Это не authenticated AuditCodec, application transition protocol, проверка подлинности evidence или A-/V-приёмка; DB constraints не доказывают их сами.

Итого: **96 unit/HTTP/architecture/toolchain tests + 18 integration tests**, typecheck/build; npm audit — 0 известных vulnerabilities. HTTP startup не импортирует runner и не запускает миграций. Readiness по-прежнему **false**, пока нет настоящих schema/key/retention checks. Далее — их реализация, затем Admin/use cases. Коммит/push, реальные звонки/Calendar/SMS/Telegram, юридические HTML и промпты не выполнялись/не изменялись.

После чистого `npm ci --ignore-scripts` повторены все тесты/build/typecheck/db:check/audit; отдельно скомпилированный `dist/commands/db-migrate.js` применён дважды в новой временной БД (одна history-строка, fixed logs, корректный путь к SQL из dist). Документы/JSON/ссылки/нумерация и `git diff --check` проходят; никаких постоянных test clusters не оставлено.

## 15. Реальная стартовая DB-подготовка и expiry cleanup

29.11.2026 добавлены catalog verifier, expected `drizzle/schema-fingerprint.json` и generator `db:fingerprint`. Generator всегда создаёт собственный временный кластер, применяет миграции и сохраняет только fingerprint метаданных и SQL hash/timestamp; рабочий URL не принимает. Runtime не создаёт reference schema/таблиц, не мигрирует и не изучает данные обращений: read-only сравнение полного каталога, history и migration artifacts под shared migration lock. Проверены column/type/default/NULL/CHECK/FK/partial UNIQUE drift, RLS, дополнительные и отключённые внутренние FK-триггеры. Сейчас baseline проверен на PostgreSQL 16.15, иной major закрыт до отдельной проверки совместимости deparsing; это не защита от последующего произвольного DDL/администратора БД/rollback данных.

`cleanupExpiredData` выбирает только candidate tenant IDs (batch до 100), обрабатывает каждый отдельной транзакцией под tenant advisory lock и полным row-lock order R-06. Время БД получено после всех ожиданий, сохраняется без потери микросекунд. Cleanup не смотрит содержимое audit, не расшифровывает и не меняет живой ciphertext, не создаёт dispatch/новые alerts, не оценивает минуты. Истёкшие неизвестные AI/Calendar оставляют минимальные recovery-gates/usage flag; lease не очищает живую операцию. Primary/child/evidence FK размыкаются до удаления. Повтор не наращивает версии уже очищенных gates и не сбрасывает recorded-флаги/расход.

Expired audit сначала DETACHED у входящих session links, затем DELETE без decrypt. Due OFFBOARDING удаляет config/контакты/ресурсы/services/usage/gates и служебные tenant-связи, живой create key RETIRED без переноса TTL, живой audit/UUID сохраняется. Anchor удаляется только после всех зависимостей/естественного audit expiry. Ранний offboarding use case/операторская команда ещё не реализованы; эта автоматическая очистка охватывает наступивший 14-дневный deadline. Неожиданная live session на этом deadline, отсутствующий recovery anchor, bigint overflow либо SQL-ошибка откатывают текущий tenant и закрывают startup, не дают скрытого reset/продления срока.

`StartupCoordinator` разделён на DATABASE_PREPARED и READY; завершение DB→schema→cleanup **не равно полной readiness**. `initialize` требует отдельный финальный verifier key/config; отсутствующая реализация не подменена успехом. HTTP main теперь опционально выполняет настоящую DB-подготовку по отдельным LOCAL_DATABASE_URL + LOCAL_CONFIRM_DATABASE с прежними local-only guards; без них остаётся health-only. DATABASE_URL/migration URL не используются как fallback, PG* не выбирают соединение. Ошибка даёт safe STARTUP_FAILED и закрытие процесса, успех — fixed DATABASE_PREPARED. Readiness всё ещё 503/false; production запрещён, бизнес-маршруты не выдуманы. Миграционный runner не входит в runtime import graph; выделено отдельное чтение migration artifacts без исполнения SQL.

Пройдены **105 unit/HTTP/architecture/toolchain tests + 47 isolated integration tests**: реальная неподготовленная БД без auto-migration, metadata drift/lock release, cleanup/повтор/два concurrent клиента, rollback после частичных updates, неизвестный и известный расход, живой/истёкший audit, due/offboarding/UUID/tombstone TTL, version overflow/missing anchors, batches >100, expiry после ожидания locks. Отдельные процессы HTTP на новых private PostgreSQL при старте/рестарте чистят DB, дают live=200/ready=503 и штатно закрывают соединение по SIGTERM. Это не двухпроцессная приёмка бизнес-use cases/реальных провайдеров.

Далее: key configuration/AuditCodec, периодический worker и безопасные repositories/use cases. Физическая ретенция при простое/PITR и disaster recovery/подавление восстановленных dispatch остаются V-блокерами. Рабочая БД/провайдеры не подключались, юридические HTML/промпты не менялись, новый коммит не создавался.

Скомпилированный `dist/main.js` отдельно прошёл тот же smoke с private PostgreSQL: schema verification/cleanup без auto-migration, корректное чтение fingerprint из distribution, live=200/ready=503, fixed logs и SIGTERM exit=0. Typecheck/build/db:check, полный npm audit (0 известных vulnerabilities), Markdown/JSON/ссылки/нумерация и `git diff --check` проходят.

## 16. Key configuration, AuditCodec, crypto budget и maintenance

29.11.2026 реализованы чистые audit domain-типы/порты и инфраструктурные adapters.
Bounded LOCAL_KEYRING_JSON содержит отдельные audit/idempotency/slot/relay/cursor
семейства, 1–8 поколений/один writer, strict размер/форму, уникальность material
между поколениями/семействами/Admin tokens. Секреты fixtures создаются CSPRNG в
памяти, ни в git, ни в SQL их нет. Snapshot содержит opaque KeyObjects без JSON
секретов. Validation не доказывает энтропию или историческую неизменность kid.

AuditCodec реализует ровно R-06: 6-byte projection с unknown/null отдельно от
known zero, 3 outcome/null, AES-256-GCM с 12-byte CSPRNG nonce/16-byte tag,
канонический AAD UUID/hour/expiry/version/kid/decimal bigint revision. До crypto
проверяет размер/формат/expiry, до decode — GCM final authentication, очищает
временные plaintext buffers. Не выдаёт raw Zod/crypto errors/cause. Codec-level
rewrap не меняет payload/hour/expiry, увеличивает revision без wraparound;
same-writer no-op не расходует quota. Persisted revision-CAS/row locking и
атомарность с call/usage ещё не реализованы.

AuditBudgetStore резервирует 1–256 encryptions одним atomic autocommit UPDATE
в отдельном Pool до tenant locks, cap 2^24. Каждый encrypt заранее потребляет
локальный permit; abort/коллизия/потеря памяти не возвращает reservation. Нет
upsert/reset/refund. Idle Pool error выключает issuer без raw SDK stack.
`audit:key-register --key-id <id>` — отдельная local-only deployment-команда:
проверяет готовую схему, регистрирует лишь configured audit kid, повтор не
сбрасывает counter. Пишет только несекретный ID, не key material/крипто-отпечаток.

Startup после schema/expiry cleanup проверяет регистрацию/cap writer, наличие
сохранённых live sessions idempotency keys и authentication живого аудита
страницами по 100. Неверный key/tag/AAD/payload даёт безопасный отказ, не «пустой
аудит». Истёкший ciphertext не decrypt/recreate; key check ничего не шифрует,
не резервирует и не rewrap. Сроки старых slot/relay/cursor поколений нельзя
доказать одним отсутствием SQL-ссылок: rollout/old writers/backup restore остаются
операционными обязательствами R-06, не автоматически закрытыми tests.

Maintenance loop запускает настоящий expiry cleanup через 60 секунд после
предыдущего завершения, без overlap/новых внешних вызовов, и в DATABASE_PREPARED
без ключей. Ошибка закрывает процесс/readiness фиксированным MAINTENANCE_FAILED;
shutdown не запускает новые tick/повторный failure callback. Ключи проверяются
до первого schedule, чтобы операции не пересекались на dedicated Client.

Локальная readiness теперь **200/true только после всех DB/schema/cleanup/key
checks и запуска maintenance**. Без DB/keys — 503/false; malformed keys/нет бюджета/
неаутентичный живой audit — отказ старта, потеря DB после READY закрывает процесс.
Production по-прежнему запрещён, business endpoints отсутствуют, Tools дают 404,
AI admission/pilot не выдаётся за готовый. Проверка dependencies не требует
настроить/активировать каждый tenant.

Пройдены **159 unit/HTTP/toolchain/crypto + 57 isolated integration tests**:
independent AES/AAD wire decode, minutes/outcome boundaries, tamper/strict/expiry/
wrong key/rotation/overflow, quota cap через независимые pools, durable reservation
при rollback, Drizzle ciphertext round-trip/nonce unique, registration CLI и
небезопасный env, authentication ошибки после первой audit page, non-overlap/
failure/shutdown, настоящий local HTTP READY и отказ при потере DB. Это не
security-аудит/вся U-/A-/V-приёмка; application lifecycle/atomic repositories,
аутентифицированный Admin audit reader и persisted rotation ещё впереди.

Следующее — repositories/use cases и Admin API. Рабочая БД/реальные провайдеры,
юридические HTML и промпты не использовались/не менялись; новый коммит не создан.

Финальная проверка после `npm ci --ignore-scripts`: build/typecheck, все 216 tests,
db:check и полный npm audit (0 известных vulnerabilities). Скомпилированные
registry/codec/budget/main отдельно прошли smoke на новой private PostgreSQL:
реальное шифрование/SQL round-trip, authentication живого аудита при старте,
ready=200 и SIGTERM exit=0, только fixed logs без secret material. Проверены
30 Markdown-файлов/274 ссылки/якоря, JSON/нумерация и `git diff --check`.

## 17. Внутренний AI lifecycle, usage и audit settlement

29.11.2026 добавлен `ApplyAiFacts`: отдельная trusted identity, strict technical
evidence CONNECTED/END_UNCONFIRMED/ENDED, Date snapshots, нормализация проверенных
AI-seconds в целые минуты через `access`. Exact seconds/start/end не сохраняются.
Структурная проверка не доказывает provider authenticity: entry point внутренний,
не зарегистрирован в HTTP/main, не заменяет resolver/admission/metadata-only adapter.

Pg lifecycle repository после общего tenant advisory/row-lock order и свежего DB
time одним commit фиксирует session, однократный usage, свой call gate, live audit
и recorded flags/alerts. Committed crypto permit передаётся до locks; нет HTTP/
budget SQL внутри транзакции. Pg audit repository аутентифицирует только живую
encrypted projection, применяет revision-CAS/новый nonce при изменении; no-op не
rewrap. Expired detach/delete не decrypt, DETACHED не возвращается в LINKED.
Auth/SQL/crypto failure откатывает весь settlement, не подменяется unknown/expiry.

Unknown end удерживает capacity. Known end/unknown seconds оставляет ENDED/PENDING
и один безопасный usage signal в исходном TTL, освобождает только свой gate:
будущий admission всё равно обязан запретить новый AI при незавершённом учёте.
Финальный coarse conflict не корректирует установленные минуты/часы. Отсутствующие/
expired/erased/rejected session не upsert; нет сброса booking recovery/usage recovery,
паузы/пилотных дат и продления source TTL.

Пройдены **179 unit/HTTP/architecture tests + 79 isolated PostgreSQL tests** вместе
с регрессией startup/retention. Два отдельных worker-процесса действительно ждут
tenant lock, получают APPLIED/REPLAY, создают один audit и одно списание 39+3=42.
Проверены out-of-order/zero/unknown/conflicts, live tamper/expiry/detach, смена writer
при mutation, rollback, nonce collision с максимумом трёх attempts, BEGIN failure
с discard checkout и потерянный ответ после реального COMMIT. Последний не вызывает
автоповтор; следующий replay видит 42, а не 45. Raw driver/crypto cause не выдаётся.

Технические operation states для проверки audit outcome вносятся fixtures;
это не реализация атомарного Calendar/Relay completion и не A-/V-приёмка целиком.
Нет admission, Admin business endpoints/reader, standalone persisted rotation,
полного operation workflow, Telegram dispatch или surviving external mock provider.
Схема/миграция/зависимости не менялись; production и реальные провайдеры запрещены.
Изменения остаются без нового коммита; push не выполнялся.

Дополнительно пройдены typecheck/build, db:check, полный npm audit (0 известных
vulnerabilities), проверка Markdown/относительных ссылок/якорей/JSON/D-/A-нумерации
и `git diff --check`. Compiled `dist` use case/repository/codec/keyring/budget
прошли smoke на новой private PostgreSQL: CONNECTED → ENDED/PENDING → поздние
61 секунды → 2 минуты → REPLAY, authenticated SQL audit и однократный баланс 41.

## 18. Внутреннее создание tenant и управление пилотом

30.11.2026 добавлены CreateTenant/ManagePilot и Pg adapters, без HTTP/main binding.
Strict settings parser нормализует Unicode names/полные phone metadata/ISO countries,
проверяет пары resource/profile и server allowlist. Частичная настройка разрешена,
но не активирует пилот; defaults — закрытая семидневная неделя/пустой каталог/
неактивный usage/IDLE gates. Repository создаёт только новый server UUID, не config
upsert к прежнему якорю. Нет содержимого обращения, snapshot/body hash в ledger.

Create key: точный domain-separated SHA-256 от issued seconds/UUIDv4, DB freshness
до verifier и при commit, исходное 168-hour окно. Live replay возвращает прежний
UUID без нового body/verifier/tenant locks/TTL; RETIRED запрещает повторное создание,
после удаления старый неизменный key отвергается по свежести. Read-only verifier
на resource candidate вызывается вне SQL locks; UNKNOWN/UNAVAILABLE/mismatch
запрещают назначение. Runtime-реализации verifier нет, тестовые — только fixtures.
SQL UNIQUE не является доказательством безопасного переиспользования ресурса.

Полный create draft/config/default state/admin action/ledger — одна транзакция.
Конкурентный UNIQUE loser откатывает всё, затем читает победивший живой key;
binding UNIQUE с тем же ключом даёт CREATE_REPLAY, иной key — RESOURCE_IN_USE.
Нет бесконечного retry или подтверждения успеха по неизвестному COMMIT. Общий
Pool helper освобождает/discard checkout и при отказе BEGIN; lifecycle использует
его же, прежние 79 integration scenarios повторно проходят.

Pilot: первая ручная активация требует CONFIGURED/полноту/ожидаемую версию,
не меняет config_version. Уже активированный CONFIGURED возвращает прежние даты/
текущий баланс даже со старой версией/неполной текущей настройкой. OFFBOARDING,
due erasure/пустой якорь не реактивируются. Локальная IANA арифметика Luxon явно
реализует D-076: spring gap вперёд, later autumn fold, 14 календарных дней вместо
фиксированных UTC-часов. Пауза/resume меняют только флаг/версию при реальной
перемене; не обрывают текущий AI и не сбрасывают баланс/пилот/gates/recovery.
Admin action и mutation фиксируются одним commit, no-op/replay историю не добавляют.

Пройдены **231 unit/HTTP/architecture tests + 98 isolated integration tests**.
Два отдельных процесса действительно ждут test barrier перед create ledger,
после чего остаётся один UUID/default state/history и CREATED/CREATE_REPLAY;
аналогично tenant lock даёт одну ACTIVATED/ALREADY_ACTIVATED пару. Binding race
также принудительно проводится после двух missed key lookups. Проверены strict
parsing, обе DST fixtures/календарные переходы, tombstone/TTL cleanup, stale version,
independent tenants/shared employee, incomplete/offboarded/erased config,
history/draft rollback/overflow и потерянные ответы реальных create/activate COMMIT.

Это не полный R-04/R-05 и не A-/V-приёмка: нет Admin business routes/полных DTO/
TenantView/PATCH/catalog/schedule/status/offboarding entry point, admission,
реальных providers/verifier/credentials или живого AI-пилота. Схема/миграции/
зависимости не менялись; новый коммит/push не создавались, юридические HTML/
промпты не менялись. Следующий участок — оставшиеся configuration use cases,
read projections и безопасное подключение Admin HTTP transport.

Typecheck/build, db:check, полный npm audit (0 известных vulnerabilities),
Markdown/JSON/276 относительных ссылок/якорей и D-/A-нумерация проходят.
Compiled dist create/pilot/Pg/calendar отдельно прошли smoke на новой private
PostgreSQL: create → changed-body replay без verifier → pause → activate →
stale-version ALREADY_ACTIVATED → resume; один tenant/пилот, четыре разрешённые
admin actions, расход 0. Логи smoke содержат только фиксированный success-код.

## 19. Локальный Admin HTTP для ручного тестирования

30.11.2026 CreateTenant/ReadTenant/ManagePilot подключены к четырём маршрутам
create/read/activate/pause только при `LOCAL_ADMIN_API=enabled`. Opt-in требует
явные LOCAL_DATABASE_URL/CONFIRM и LOCAL_KEYRING_JSON; до настоящей DB/schema/
cleanup/key readiness мутации недоступны. Без opt-in прежний auth/health-only
режим остаётся. Production отклоняется до конструирования mock adapters/HTTP routes.

Статический synthetic fixture verifier принимает только явно перечисленные
mock profiles, фиксированный тестовый номер, mock-agent-* и mock-calendar-* на
example.invalid. Необъявленное/неподходящее — UNKNOWN, UNKNOWN/UNAVAILABLE не дают
draft/привязку. Реальных credentials/provider HTTP нет. В этой composition нет
dispatch-capable adapters/отложенных внешних эффектов, но это **не реальное
assignment/reuse proof и не stateful mock**. Перед появлением dispatch нужен
mock control plane с историей/неизвестными исходами, переживающий рестарт backend.

Transport: timing-safe Admin boundary, один rate bucket для identity обоих
rotation tokens (60/min/process), unauth 30/min/socket IP с TTL/cap, без доверия
X-Forwarded-For. Только route-owned body reader, 512 KiB/2 KiB и read budget 5s,
10s headers/30s controller; MIME/UTF-8 без compression, decoded duplicate keys/
depth >12/unpaired surrogate/non-object root запрещены до use case. Нет generic
body/SQL/request logging. Unknown fields дают только фиксированный $/UNKNOWN_FIELDS;
parser/Zod/driver errors/значения не эхоятся. 405/Allow без implicit HEAD, GET body/
query и duplicate create headers запрещены, no-store/нет ETag/304/CORS.

ReadTenant получает согласованную explicit TenantView/catalog projection под
общим tenant lock, валидирует output и повторно проверяет erasure по DB time.
OFFBOARDING читается лишь до срока; erased/malformed config не становится пустой
или фиктивно успешной. Нет ledger/usage/crypto/call/operation linkage в ответе.
Мутации возвращают только allowlisted R-05 DTO; config CAS не использует If-Match.

Пройдены **285 unit/HTTP/architecture tests + 103 isolated integration tests**:
полная прежняя регрессия, transport/timeout/rate protections, реальные HTTP
create → GET → activate → pause/conflict/resume → restart → replay, один tenant/
пилот/разрешённая history. Read erasure пересекается во время ожидания lock; потеря
Admin Pool DB закрывает процесс. Логи содержат только fixed module/code, без
секретов/PII. Реальные провайдеры, полный R-04/R-05 и A-/V-приёмка не заявляются.

[Ручная инструкция](../specifications/spec-local-admin-testing.md) создаёт отдельный
private PostgreSQL socket/cluster, секреты вне git с private permissions, явно
запускает миграции/key registration и показывает curl/Postman. Имеющийся `.env`/
рабочая БД не меняются. Схема/миграции/зависимости прежние. Нет PATCH/catalog/
schedule/status/audits/recovery/Tools/provider callbacks/AI admission или живых
Calendar/SMS/Telegram. Изменения остаются без нового коммита/push; юридические
HTML/промпты и посторонние пользовательские изменения не редактировались.

Дополнительно прошли typecheck/build, db:check, полный npm audit (0 известных
vulnerabilities), Markdown/JSON/31 файл/286 ссылок и D-/A-нумерация; shell-блоки
ручной инструкции прошли bash syntax check. Compiled `dist/main.js` отдельно
прошёл HTTP smoke create/read/activate/pause/replay/SIGTERM с private PostgreSQL.
Исполнена и сама стартовая инструкция: новый gloso_manual cluster/socket,
генерация private client.env (проверен режим 600), явные миграция/key registration,
build и HTTP create/activate без утечки token/response в логи. Проверочные процессы
остановлены, их временные кластеры/секреты удалены. `git diff --check -- backend docs`
проходит; замечания общей проверки относятся к прежним пользовательским изменениям
landing_page_v2.html, они не исправлялись и не включены в backend scope.

## 20. Настройки, каталог и расписание через Admin API

30.11.2026 добавлены PATCH tenant/PUT services/PUT schedule поверх прежнего
opt-in transport: всего семь Admin операций. Старые uncommitted изменения
сохранены; рабочая БД, настоящие провайдеры, юридические HTML/промпты и сторонний
landing_page_v2.html не затрагивались. Новые endpoints billing/OTP/старых визитов/
каскадного удаления не добавлены; схема/миграции/зависимости прежние.

MutateTenant разбирает strict DTO, нормализует только переданные patch поля.
Для ресурса preflight завершает короткую транзакцию до read-only verifier;
неизменённая привязка/no-op не требует новой verification. Новый non-null
candidate должен точно совпасть по kind/ID/profile; UNKNOWN/UNAVAILABLE/mismatch
не сохраняют даже несвязанные поля. В commit-транзакции повторяются lifecycle/
expected_config_version и актуальные gates/незавершённые call/BOOKING, включая
неизвестное состояние с истёкшим окном: TTL не является доказательством конца.
Profile ref рассматривается как principal identity; обычная rotation того же
профиля не подменяет её. Calendar/principal нельзя сменить/отвязать при booking
не-IDLE/незавершённой BOOKING; voice/agent — при call gate/незавершённом AI.
Mode/остальные нересурсные параметры меняются без сброса recovery/старых прав.

ServiceWrite id=null создаёт server UUID, ненулевой обновляет только свой ID;
неизвестный/чужой одинаково SERVICE_NOT_FOUND. Пропущенные услуги отключаются,
не удаляются/не освобождают ID. Максимум 200 проверяется на **все stored rows**,
включая disabled, под tenant-lock; не только на длину запроса. Duplicate IDs
отклоняются до SQL. После потерянного PUT-ответа клиент делает GET/server-ID
сопоставление, не пересылает null с новым version вслепую.

Schedule replacement требует все семь ISO-дней/все параметры, strict version 1,
действительные уникальные Gregorian dates 0001–9999. Массивы/поля ограничены,
интервалы/даты сортируются, только соседние интервалы объединяются. Реальный
перерыв сохраняется, overlap/дубликаты/overnight отвергаются, 24:00 конца
разрешено. Это конфигурация, не DST/UTC расчёт свободных слотов/праздников.

Config/version/updated_at/catalog/schedule/admin_action и проверенная TenantView
имеют один commit. Нормализованный актуальный no-op не меняет version/updated_at/
history; stale version даёт конфликт. Неизвестный COMMIT не повторяется; ошибка
SQL/history/overflow/output validation откатывает всё. Другие tenant, usage/
pilot dates/gates/create ledger/исходные операции не переписываются.

Пройдены **310 unit/HTTP/architecture + 119 isolated PostgreSQL integration tests**.
Новая регрессия включает no-op/normalization, mode/recovery preservation,
initial assignment/activation partial config, blocked principal changes,
version/gate изменение между verifier и commit, unknown/foreign service IDs,
200 disabled cap, breaks/24:00/canonical schedule, SQL/history/version-overflow
rollback и lost services COMMIT без новых UUID при stale retry. Два отдельных
worker-процесса с одним version дают один commit/один conflict. Реальный HTTP
возвращает allowlisted TenantView; методы/размеры/auth/readiness/rate guards
сохранены. Это не полный R-04/R-05, A-/V-план и не provider fencing.

Далее — status/operation/audit/recovery projections и оставшиеся Admin use cases,
offboarding operator entry point, затем AI admission и полный Calendar/Relay
workflow с stateful external mocks. Ручной повтор теста владельцем не требуется
для продолжения локальной разработки; автоматическая/compiled проверка не
заменяет будущие реальные контрактные/сквозные испытания до живого пилота.

Финальная проверка: typecheck/build, полный npm audit (0 известных vulnerabilities),
db:check и `git diff --check -- backend docs` проходят. Проверены 31 Markdown-файл,
286 относительных ссылок/якорей, JSON/D-/A-нумерация и bash syntax ручных примеров.
Compiled `dist/main.js` отдельно прошёл private-DB HTTP smoke: create → PATCH →
services → schedule/canonical no-op → stale version/unknown service → SIGTERM.
Результат: один service ID, четыре admin actions, без внешних эффектов/секретов
в логах. Проверочные процессы/кластеры удалены; изменения остаются незакоммиченными.

## 21. Безопасные страницы операций и аудита

30.11.2026: ReadAdminRecords/PgAdminRecordsRepository и два GET operations/audits
подключены к прежнему local opt-in transport; всего девять Admin операций.
Статус пока не подключён: его allowed snapshot требует отдельной tenant-specific
готовности адаптеров/holiday coverage, не фиктивного true по наличию DB-строк.
Настоящие провайдеры/AI admission/recovery/offboarding command не добавлены.

Строгий query parser допускает только limit 1..100 (default 50) и cursor,
отклоняет дубли/unknown keys/malformed percent/размер >4 KiB без echo.
UUID keyset ограничен tenant и expires_at>clock_timestamp(), limit+1 без OFFSET/
total. HmacAdminCursor использует независимое семейство cursor, fixed canonical
ASCII JSON и домен gloso:cursor:v1, bounded canonical base64url/32-byte tag и
constant-time comparison. Scope включает resource/tenant/limit; TTL ≤900 секунд
и не позже expiry последней строки (floor до секунды). Неверный/подменённый/
просроченный cursor даёт INVALID_CURSOR; старый ключ работает в bounded keyring
до удаления оператором, writer rotation не делает его новым cursor.

Все locks берутся в общем порядке; cursor/expiry проверяются по DB time после
ожидания. Ciphertext выбирается только живой, authenticated decode выполняется
для всей выбранной страницы, затем expiry фильтруется ещё раз по фиксированному
финальному времени страницы. Нет decrypted partial response при повреждении/
неизвестном ключе. Только audit_id/hour_start/целые nullable минуты/три outcome
либо null/час expiry; скрытые точные метки, crypto columns и call linkage не
выдаются. Операции — шесть полей R-05, без provider/calendar refs/ключей/payload.
Read не делает rewrap/INSERT/history/продление или восстановление удалённых строк.
Operations требуют config до erase_after, audit — существующий UUID-якорь, даже
без config. Конфигурация/usage/gates не создаются для якоря обратно.

Пройдены **323 unit/HTTP/architecture tests + 126 isolated integration tests**,
typecheck/build. Новые проверки: подпись/domain/canonical JSON/duplicate keys/
TTL/scope/rotation, transport query/output guards, UUID keyset после удаления
границы, исключение чужих/expired строк, null против 0, corrupt live/expired
ciphertext, неизменность SQL-строк после GET, anchor/OFFBOARDING, cursor и operation
expiry при ожидании tenant lock. Реальный HTTP проверяет обе страницы, no-store,
safe errors и отсутствие частичной страницы при повреждённом живом аудите.
Временные PostgreSQL кластеры закрыты/удалены тестовым helper; рабочая БД,
landing_page_v2.html, юридические HTML и промпты не менялись. Коммита нет.

Далее — tenant status с настоящими локальными readiness/holiday checks, затем
recovery и внутренний offboarding entry point. Успешные страницы не доказывают
готовность звонков/пилота, A-/V-приёмка целиком не закрыта.

Дополнительно собранный `dist/main.js` прошёл private-DB smoke: create → два
encrypted audit fixture (null/0) → две UUID-страницы → отказ cross-resource cursor
→ пустые operations → corrupt audit/503 без partial response → SIGTERM exit=0.
Проверочный кластер удалён, секретов/содержимого в fixed logs нет. `npm audit`:
0 известных уязвимостей; `git diff --check -- backend docs` проходит.

## 22. Голосовой маршрут: локальная реализация, не готовность к пилоту

Этапы 1–5 выполняются только в `feat/voice-migration`. Статус: **NOT READY FOR
PROD** — нет допуска к production, слиянию в `main` или живому пилоту. `main`
сохранён на `1307a22`; R0 — тег `baseline-pre-voice-migration`. В конфигурации
активны `PRODUCTION_NOT_SUPPORTED` и `LOCAL_MEDIA_STREAMS_ONLY`. `VOICE_RUNTIME`
имеет значения `sip|media-streams`, default — `sip`; сочетание
`VOICE_RUNTIME=media-streams` с остаточными `ELEVENLABS_*` fail-closed.

Фактически реализовано:

- Локальные аудио- и voice-engine адаптеры находятся в `src/infrastructure/`;
  `voice:probe` и `voice:media-probe` остаются локальными probe-командами.
- Media Streams подключается только после подписанного inbound и admission.
  In-memory grant/call-local trusted context ограничены: до 64 pending grants,
  до 32 WebSocket, handshake 5 секунд, TTL 180 секунд и 60 секунд grace.
  `AccountSid`/`CallSid`/`StreamSid` привязаны к одному замороженному контексту;
  кадры проверяют привязку и sequence. При закрытии аудио и контакт очищаются;
  служебная привязка остаётся до подтверждения завершения или срока допуска
  плюс 60 секунд.
- `twilio-stream-timing` остаётся диагностикой. Согласованные подписанные
  `stream-started` и `stream-stopped` принимаются и после закрытия сокета;
  одновременные уведомления ждут одного применения факта завершения. Это
  не подтверждает длительность AI и не списывает минуты. Durable `StreamSid`
  нет: потеря процесса оставляет незавершённый исход в recovery.
- `call-local-voice-action-port.ts` предоставляет read-only availability,
  одноразовую call-local карту `slotRef → slot_id`, серверный `relay_token` и
  `attemptBudget = 1` для мутаций. Ключи привязаны к доверенным tenant/call;
  Calendar/Relay `UNKNOWN` автоматически не повторяется.
- D-078 v1 реализован через строгий `LocalIntentSchema` с пятью ветками,
  `safeText` и 27-ключевым рекурсивным deny-list; нарушение закрывает WS с `1008`.
  Structured intent ограничен 512 токенами и ответом до 16 KiB; ответ,
  оборванный по `finish_reason=length`, не применяется. History cap — 12 записей
  и 16 KiB UTF-8; call-local history очищается при закрытии. PII/аудио/транскрипты
  не пишутся в БД, fixed logs, Telegram или `AuditCodec`.
- Локальные HTTP/WebSocket тесты проверяют допуск, контакт, озвучивание двух
  вариантов, выбор второго и единственную попытку после подтверждения. Проверены
  преждевременный ответ, озвучивание подтверждённого и неизвестного исходов
  Calendar, принятого Relay без подтверждения визита и завершение по
  подписанному уведомлению. Голосовые движки и провайдеры в этих тестах заменены
  заглушками.

Открытые предусловия живого пилота:

1. GitHub показывает `TimurSurkis/gloso` как `Public`. Владелец должен решить,
   сделать ли репозиторий `Private` или провести отдельный аудит периметра и
   явно принять риск.
2. Нужны отдельные проверки secrets/TLS на целевом узле; локальные тесты их не
   подтверждают.
3. Автоматический post-restart settlement потребует отдельного PR `0002_*`:
   durable `StreamSid`, новый `schema-fingerprint.json` и двухпроцессный тест
   рестарта. До этого потерянная in-memory привязка не превращается в успешный
   settlement и не списывается в ноль.

Расхождение `schema-contract.integration.test.ts` воспроизведено на `main` и
исправлено в эталонном SQL этой ветки. Эталон учитывает существующую колонку
`call_sessions.voice_finish_requested` и два частичных уникальных индекса
из `0001_twilio_voice.sql`.

Прогон в WSL2 (Ubuntu 24.04, Node v22.23.5, PostgreSQL 16.16): `git diff --check` — PASS; `npm run check` — PASS (51/51 files, 598 passed | 1 skipped); `npm run db:check` — PASS. `npm run voice:probe` (`BAD_CONFIGURATION`) и `npm run voice:media-probe` (`MEDIA_STREAMS_PROBE_INVALID_CONFIG`) завершились fail-closed без живого SMS/Calendar. Полный `npm run test:integration`: 28/29 files PASS (263 passed | 1 failed | 10 skipped); единственный fail — неизменённый pre-existing `tests/integration/schema-contract.integration.test.ts:57` (145 vs 144 колонок из-за `0001_twilio_voice.sql` на `main`). Допуска к production, слиянию в `main` и живому пилоту нет.

После исправления эталонной схемы полный повтор на временном PostgreSQL 16:
29/29 файлов, 264 теста прошли, 10 пропущено.

Локальный прогон 26.12.2026: `whisper.cpp` v1.8.4, Piper 1.4.1
(`gosia`/`darkman`), `llama.cpp` b7758 и Qwen2.5-3B-Instruct Q4_K_M.
На пяти синтетических телефонных репликах `voice:probe` распознал контрольные
значения в 3/5 случаев на `base` и в 3/5 на `small`. Имя не совпало на обеих
моделях. Оценка времени до слышимого ответа — 5,0–6,2 с на `base` и
7,7–11,9 с на `small`; это замер на одном компьютере, без телефонной линии.
Отдельный запрос на проверку свободного времени с текущей инструкцией
структурного маршрута получил ответ, который не соответствует `LocalIntentSchema`.
Успешная запись с реальной языковой моделью пока не подтверждена.

На подписанном локальном потоке прошли голосовой выбор контакта (в том числе
отказ и переход к клавиатуре) и выбор второго слота с перебиванием, повторным
подтверждением и озвучиванием успешного результата. Отдельная проверка
маскирования распознанного имени прошла изолированно, но дала сбой при
совместном прогоне: запрос в модель не ушёл. Это не проверка маскирования на
структурном маршруте перед облачной моделью.

После диагностики структурный маршрут передаёт серверу локальной модели
JSON-схему и проверяет результат в backend. В тесте с готовой синтетической
транскрипцией модель выбрала второй слот, а Gloso создал тестовую запись после
отдельного подтверждения. Синтетическая реплика с датой словами показала, что
валидный JSON ещё не гарантирует правильные даты. Тест маскирования проверяет
оба безопасных результата распознавания имени: `[IMIE]` для точного совпадения
и отсутствие запроса, если совпадение не доказано. Подключение маскирования
к структурному маршруту перед облачной моделью остаётся отдельной задачей.

Совместный голосовой прогон выявил часовую ошибку в январе: локальная модель
подставила летнее смещение. Модель теперь передаёт местные часы, а Gloso
вычисляет смещение `Europe/Warsaw` в каждой точке диапазона. Неоднозначные
границы при переводе часов требуют нового ответа звонящего. В этом же прогоне
модель подставляла `N/A` после неполного распознавания; такие значения теперь
отклоняются как недостающие данные.

Финальный локальный прогон с Whisper, Piper и Qwen на одном подписанном
потоке подтвердил ожидаемый январский диапазон 09:00–17:00, выбор второго
слота, перебивание, отдельное подтверждение и озвучивание результата заглушки
Calendar. Для входящего аудио использована воспроизводимая синтетическая
реплика с одним именем. В других пробах составные имена сливались или
распознавались частично; этот прогон не подтверждает качество распознавания
имени и фамилии.
