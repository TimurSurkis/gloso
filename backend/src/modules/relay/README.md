# relay

Одна логическая заявка сотруднику по R-02/R-05, без подтверждения визита.
`calls` реализует durable claim/authorize/finalize первичной `RELAY_SMS`
операции: один ключ на разговор, `PENDING/PREPARED`, единственный
`PREPARED → AUTHORIZED`, `ACCEPTED_BY_PROVIDER` → `HANDLED` + `RELAY_SENT`,
`UNKNOWN` → `UNCERTAIN` без повторной отправки.
Нет архива содержания и долговечной SMS-очереди; SmsPort, in-memory retries
1/3 s и доверенный reason/intent ещё не реализованы. Будущие `domain`/
`application` отделяют ACCEPTED/UNKNOWN/NO_ACCEPT через порт.
