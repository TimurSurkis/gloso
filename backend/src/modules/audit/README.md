# audit

Allowlist, AES-GCM/AAD, coarse time, связь и ретенция по R-06.
`domain/audit.ts` задаёт только разрешённую проекцию/три outcome/null, без PII.
`application/ports.ts` — AuditCodec и заранее committed EncryptionPermit;
domain/application не импортируют HTTP/SQL/SDK.

Адаптеры: `src/infrastructure/audit-codec.ts`, `keyring.ts` и database audit-budget/
verify-keys. Реализованы 6-byte AES-256-GCM/AAD, expiry/strict decode и codec-level
rewrap; committed reservations до tenant-lock, без refund/upsert бюджета.
Cleanup/startup/periodic worker отдельно, без decrypt истёкших строк.

`domain/outcome.ts` задаёт приоритет технических BOOKING/Relay/unknown/failed.
Database audit-repository под общим tenant lock аутентифицирует живую проекцию,
вставляет первый аудит, обновляет через revision-CAS либо detach/delete без decrypt.
Lifecycle repository фиксирует это атомарно с call/usage/gate/alert flags.

Provider evidence verification, authenticated Admin page reader, самостоятельная
persisted rotation и атомарные operation workflows ещё не реализованы.
Codec-level rewrap не является самостоятельным SQL update или разрешением
повторного внешнего dispatch; lifecycle no-op не выполняет скрытую ротацию.
