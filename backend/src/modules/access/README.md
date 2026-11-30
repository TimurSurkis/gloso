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
AI admission и status ещё не реализованы; живой AI-пилот не включён.
Billing, продление/возврат минут не входят в первый релиз.
