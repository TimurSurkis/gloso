# tenants

Настройки, каталог, расписание и lifecycle по R-04. `domain` содержит разрешённые
настройки/полноту/resource identity; `application` — strict create parser с full
phone metadata/server profile allowlists и CreateTenant. Нет клиентов/копий визитов.

Create key проверяется по DB time, replay не меняет прежние настройки/verifier/TTL.
Verifier вызывается вне SQL locks; Pg adapter создаёт новый UUID/config/default
state/admin action/ledger атомарно, UNIQUE loser откатывает весь draft и читает
winner key. Нет config upsert к произвольному старому якорю/обхода tombstone.

Это внутренний use case, не HTTP/auth boundary. Config PATCH/read/TenantView,
services/schedule mutation и offboarding entry point ещё не реализованы;
реального/автоматически успешного runtime ResourceAssignmentVerifier нет.
