# access

Пилот и однократный расход по R-01, отдельно от calls/booking.
`domain/ai-minutes.ts` считает ceil только проверенных AI-seconds, отдельно от
условий пилота/телефонии; unknown сюда не передаётся. HTTP/SQL/SDK не импортирует.
Атомарное однократное списание реализовано в lifecycle database adapter;
`application/manage-pilot.ts` и Pg adapter реализуют внутренние первую активацию/
идемпотентный повтор и version-CAS паузу/resume с atomic admin_actions. Локальный
WarsawPilotCalendar применяет D-076 (spring gap вперёд, later fold), не время визита.
Активация не меняет config_version; повтор не сбрасывает даты/минуты/recovery.
Activate/pause подключены к opt-in защищённым локальным Admin routes после readiness.

`application/tenant-status.ts` — общий read model/blockers для status и admission:
фиксированный порядок девяти причин, `usage_unresolved` из постоянного флага или
живого `ENDED/PENDING`, отдельные readiness/holiday checks и `max_ai_seconds` в
snapshot. Booking `RECOVERY_REQUIRED` не блокирует AI (новое обращение идёт Relay).
Admission использует те же blockers, но сохраняет durable `REJECTED` только для
policy-причин; readiness/holiday failure — fail-closed без строки.
AI admission и status реализованы как внутренние/Admin use cases; живой AI-пилот
не включён, real dispatch adapter отсутствует. Billing, продление/возврат минут
не входят в первый релиз.
