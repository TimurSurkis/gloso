import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import type { TenantTransaction } from './tenant-locks.js';

/** Own the checkout even if BEGIN fails before Drizzle's rollback block. No
 * retries here: an unknown COMMIT must be handled by an explicit later replay.
 */
export async function poolTransaction<T>(pool: Pool, run: (tx: TenantTransaction) => Promise<T>): Promise<T> {
  const client = await pool.connect(); let discard = false;
  try { return await drizzle(client, { logger: false }).transaction(run); }
  catch (error: unknown) { discard = true; throw error; }
  finally { client.release(discard); }
}
