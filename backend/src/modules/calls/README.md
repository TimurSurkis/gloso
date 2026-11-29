# calls

Доверенный контекст, допуск и AI lifecycle по R-01. Provider IDs не берутся из LLM.
`domain/lifecycle.ts` монотонно объединяет AI-факты по сохраняемым часам/минутам.
`application/apply-ai-facts.ts` валидирует внутреннее technical evidence и
снимки Date inputs, округляет проверенные секунды через `access` и вызывает порт.
`PgCallLifecycleRepository` атомарно фиксирует session/usage/audit/gate/alerts.
Нет Express/Drizzle/SDK в domain/application.

Use case не зарегистрирован в HTTP/main; identity/evidence должен предоставить
будущий verified resolver/adapter, не JSON модели. Admission, resolver,
metadata-only reconciliation и provider verification ещё не реализованы.
