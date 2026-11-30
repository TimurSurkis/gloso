# tenants

Настройки, каталог, расписание и lifecycle по R-04. `domain` содержит разрешённые
настройки/полноту/resource identity; `application` — strict create parser с full
phone metadata/server profile allowlists и CreateTenant. Нет клиентов/копий визитов.

Create key проверяется по DB time, replay не меняет прежние настройки/verifier/TTL.
Verifier вызывается вне SQL locks; Pg adapter создаёт новый UUID/config/default
state/admin action/ledger атомарно, UNIQUE loser откатывает весь draft и читает
winner key. Нет config upsert к произвольному старому якорю/обхода tombstone.

Use cases отделены от HTTP/auth boundary. CreateTenant и ReadTenant подключены
к opt-in Admin routes; ReadTenant/view schema/Pg adapter возвращают только
проверенную конфигурационную проекцию/каталог до erasure, без raw ORM/SQL payload.
MutateTenant/Pg adapter реализуют PATCH/services/schedule с version-CAS и
admin_action в одной транзакции, no-op без history/updated_at, verifier вне SQL
и повторными resource/gate guards. Каталог не удаляет пропущенные IDs, учитывает
disabled в лимите 200; расписание канонизируется без потери перерывов/без ночных
интервалов, конец 24:00 разрешён. Это не расчёт свободных слотов или Calendar HTTP.
Offboarding entry point ещё не реализован.
Реального/автоматически успешного verifier нет: opt-in позволяет лишь явные synthetic
fixture verdicts без provider dispatch, не доказательство live reuse/готовности AI.
