# bookings

Единственный Calendar dispatch, gate и evidence-based recovery по R-02/R-03.
`calls` уже реализует durable claim/authorize/finalize первичной `BOOKING`
операции (owner/version CAS, `external_ref`, booking gate `BUSY → IDLE/
RECOVERY_REQUIRED`). Будущие `domain`/`application` здесь используют CalendarPort
вне SQL-транзакций; перенос/удаление не добавляются.
Живой Calendar adapter, `readBusy`/`inspectEvent` и recovery check/resolve ещё
не реализованы.
