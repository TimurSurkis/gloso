export type DatabaseErrorCode = 'DATABASE_UNAVAILABLE' | 'SCHEMA_INVALID' | 'RETENTION_FAILED';

/** Never retain a driver exception, SQL, parameters or nested cause. */
export class DatabaseError extends Error {
  constructor(readonly code: DatabaseErrorCode) {
    super(code);
    this.name = 'DatabaseError';
  }
}
