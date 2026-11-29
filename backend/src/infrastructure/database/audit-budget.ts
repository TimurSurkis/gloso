import type { Client, Pool } from 'pg';
import type { EncryptionPermit } from '../../modules/audit/application/ports.js';
import { AuditError } from '../../modules/audit/domain/audit.js';
import { keyIdSchema } from '../keyring.js';

class ReservedEncryptions implements EncryptionPermit {
  #remaining: number;
  constructor(readonly keyId: string, count: number) { this.#remaining = count; }
  consume(): void {
    if (this.#remaining < 1) throw new AuditError('AUDIT_BUDGET_UNAVAILABLE');
    this.#remaining -= 1;
  }
}

/** A separate Pool owns each autocommit reservation. Never pass a tenant tx/
 * perform this from inside its locks. No SELECT then UPDATE race, no upsert,
 * decrement/refund, persisted per-audit link or secret material.
 */
export class AuditBudgetStore {
  #available = true;
  constructor(private readonly pool: Pool) {
    // pg emits idle-client errors outside a query promise. Do not let its raw
    // event become an uncaught SDK stack; disable this issuer until recreated.
    this.pool.on('error', () => { this.#available = false; });
  }
  async reserve(keyId: string, count = 256): Promise<EncryptionPermit> {
    try {
      if (!this.#available) throw new Error();
      keyIdSchema.parse(keyId);
      if (!Number.isInteger(count) || count < 1 || count > 256) throw new Error();
      const result = await this.pool.query(`UPDATE public.audit_key_budgets
        SET reserved_encryptions=reserved_encryptions+$2
        WHERE key_id=$1 AND reserved_encryptions+$2<=16777216 RETURNING key_id`, [keyId, count]);
      if (result.rowCount !== 1) throw new Error();
      return Object.freeze(new ReservedEncryptions(keyId, count));
    } catch {
      throw new AuditError('AUDIT_BUDGET_UNAVAILABLE');
    }
  }
}

/** Deployment only. Idempotent registration cannot reset an existing counter. */
export async function registerAuditKey(client: Client, keyId: string): Promise<void> {
  try {
    keyIdSchema.parse(keyId);
    await client.query('INSERT INTO public.audit_key_budgets (key_id) VALUES ($1) ON CONFLICT (key_id) DO NOTHING', [keyId]);
  } catch { throw new AuditError('AUDIT_BUDGET_UNAVAILABLE'); }
}
