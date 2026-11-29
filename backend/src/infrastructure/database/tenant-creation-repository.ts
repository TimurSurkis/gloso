import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { TenantAdminError } from '../../modules/tenants/domain/tenant.js';
import type { TenantSettings } from '../../modules/tenants/domain/tenant.js';
import type { TenantCreateKey, TenantCreated, TenantCreationRepository } from '../../modules/tenants/application/create-tenant.js';
import { poolTransaction } from './pool-transaction.js';
import { databaseTime, lockTenantRows } from './tenant-locks.js';
import * as schema from './schema.js';

function uniqueConstraint(error: unknown): string | undefined {
  for (let n = 0; n < 3 && typeof error === 'object' && error !== null; n += 1) {
    const value = error as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (value.code === '23505' && typeof value.constraint === 'string') return value.constraint;
    error = value.cause;
  }
  return undefined;
}
const bindingConstraints = new Set(['tenant_voice_binding', 'tenant_agent_binding', 'tenant_calendar_binding']);
type KeyProjection = { state: string | null; tenantId: string | null; fresh: boolean };

/** New UUID only: there is deliberately no "create config for anchor" upsert.
 * Replay is one MVCC read, never a lock/mutation of the original tenant.
 */
export class PgTenantCreationRepository implements TenantCreationRepository {
  #available = true;
  constructor(private readonly pool: Pool) { pool.on('error', () => { this.#available = false; }); }

  async inspectKey(key: TenantCreateKey): Promise<TenantCreated | null> {
    try {
      if (!this.#available) throw new Error();
      const result = await this.pool.query<KeyProjection>(`WITH instant AS MATERIALIZED (SELECT clock_timestamp() AS value)
        SELECT k.state,k.tenant_id AS "tenantId",($2::numeric>=extract(epoch FROM i.value)-300
          AND $2::numeric<=extract(epoch FROM i.value)+30) AS fresh
        FROM instant i LEFT JOIN public.tenant_create_keys k ON k.key_digest=$1 AND k.expires_at>i.value`,
      [Buffer.from(key.digest), key.issuedSeconds]);
      return this.keyResult(result.rows[0]!);
    } catch (error: unknown) {
      if (error instanceof TenantAdminError) throw error;
      throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
    }
  }

  async create(key: TenantCreateKey, settings: TenantSettings): Promise<TenantCreated> {
    try {
      if (!this.#available) throw new Error();
      return await poolTransaction<TenantCreated>(this.pool, async (tx) => {
        const tenantId = randomUUID();
        await lockTenantRows(tx, tenantId);
        // Repeat lookup/freshness after waits/verification. Never take the
        // create-key row lock ahead of the tenant lock or mutate replay data.
        const { cutoff, now } = await databaseTime(tx);
        const keyState = await tx.execute<KeyProjection & Record<string, unknown>>(sql`SELECT k.state,k.tenant_id AS "tenantId",
          (${key.issuedSeconds}::numeric>=extract(epoch FROM ${cutoff}::timestamptz)-300
           AND ${key.issuedSeconds}::numeric<=extract(epoch FROM ${cutoff}::timestamptz)+30) AS fresh
          FROM (SELECT 1) i LEFT JOIN public.tenant_create_keys k ON k.key_digest=${Buffer.from(key.digest)}
            AND k.expires_at>${cutoff}::timestamptz`);
        const replay = this.keyResult(keyState.rows[0]!);
        if (replay !== null) return replay;
        const weekly = { '1': [], '2': [], '3': [], '4': [], '5': [], '6': [], '7': [] };
        await tx.insert(schema.tenants).values({ id: tenantId });
        await tx.insert(schema.tenantConfig).values({ ...settings, tenantId,
          allowedContactCountries: settings.allowedContactCountries === null ? null : [...settings.allowedContactCountries],
          schedule: { schema_version: 1, weekly, exceptions: [] }, createdAt: now, updatedAt: now });
        await tx.insert(schema.pilotUsage).values({ tenantId });
        await tx.insert(schema.callGates).values({ tenantId });
        await tx.insert(schema.bookingGates).values({ tenantId });
        // Timestamp the ledger/history in the finishing part of the tx, after
        // unique resource waits. No refresh on replay, no body/config hash.
        const finish = await databaseTime(tx);
        const fresh = await tx.execute<{ fresh: boolean }>(sql`SELECT ${key.issuedSeconds}::numeric
          BETWEEN extract(epoch FROM ${finish.cutoff}::timestamptz)-300 AND extract(epoch FROM ${finish.cutoff}::timestamptz)+30 AS fresh`);
        if (!fresh.rows[0]!.fresh) throw new TenantAdminError('IDEMPOTENCY_WINDOW_EXPIRED');
        await tx.execute(sql`INSERT INTO public.admin_actions (action_id,tenant_id,actor,action,occurred_at,expires_at)
          VALUES (${randomUUID()},${tenantId},'ADMIN','TENANT_CREATED',${finish.cutoff}::timestamptz,${finish.cutoff}::timestamptz+interval '168 hours')`);
        await tx.execute(sql`INSERT INTO public.tenant_create_keys (key_digest,tenant_id,state,first_seen_at,expires_at)
          VALUES (${Buffer.from(key.digest)},${tenantId},'CREATED',${finish.cutoff}::timestamptz,${finish.cutoff}::timestamptz+interval '168 hours')`);
        return { status: 'CREATED', tenantId };
      });
    } catch (error: unknown) {
      const constraint = uniqueConstraint(error);
      if (constraint === 'tenant_create_keys_pkey' || (constraint !== undefined && bindingConstraints.has(constraint))) {
        // Only a confirmed SQL constraint failure enters this path, after the
        // entire draft rolled back. Unknown COMMIT never retries/reads as success.
        const winner = await this.inspectKey(key);
        if (winner !== null) return winner;
        if (bindingConstraints.has(constraint)) throw new TenantAdminError('RESOURCE_IN_USE');
      }
      if (error instanceof TenantAdminError) throw error;
      throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
    }
  }

  private keyResult(row: KeyProjection): TenantCreated | null {
    if (row.state === 'RETIRED') throw new TenantAdminError('IDEMPOTENCY_KEY_CONSUMED');
    if (row.state === 'CREATED' && row.tenantId !== null) return { status: 'CREATE_REPLAY', tenantId: row.tenantId };
    if (row.state !== null) throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
    if (!row.fresh) throw new TenantAdminError('IDEMPOTENCY_WINDOW_EXPIRED');
    return null;
  }
}
