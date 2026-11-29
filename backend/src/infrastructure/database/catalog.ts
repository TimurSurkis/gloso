import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Client } from 'pg';

/** Metadata only. No tenant/config/operational/audit values are read. The
 * deployment fingerprint is generated on a new isolated DB, never learned
 * from the runtime database. Stable deparsing is verified on PostgreSQL 16.
 */
export async function catalogFingerprint(client: Client): Promise<string> {
  return drizzle(client, { logger: false }).transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL search_path = pg_catalog`);
    await tx.execute(sql`SET LOCAL TimeZone = 'UTC'`);
    await tx.execute(sql`SET LOCAL IntervalStyle = 'postgres'`);
    await tx.execute(sql`SET LOCAL statement_timeout = '10s'`);
    const tables = await tx.execute(sql`SELECT c.relname AS name,c.relkind AS kind,
      c.relrowsecurity AS rls,c.relforcerowsecurity AS force_rls,c.relpersistence AS persistence
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('public','drizzle') AND c.relkind IN ('r','p','v','m','f')
      ORDER BY n.nspname,c.relname`);
    const columns = await tx.execute(sql`SELECT n.nspname AS schema,c.relname AS table_name,
      a.attname AS name,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull AS required,
      a.attidentity AS identity,a.attgenerated AS generated,a.attcollation::regcollation::text AS collation,
      pg_get_expr(d.adbin,d.adrelid) AS default_value
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
      LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
      WHERE n.nspname IN ('public','drizzle') AND c.relkind IN ('r','p','v','m','f')
      ORDER BY n.nspname,c.relname,a.attnum`);
    const constraints = await tx.execute(sql`SELECT n.nspname AS schema,c.relname AS table_name,
      k.conname AS name,k.contype AS type,pg_get_constraintdef(k.oid) AS definition,
      k.convalidated AS validated,k.condeferrable AS deferrable,k.condeferred AS deferred
      FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('public','drizzle') ORDER BY n.nspname,c.relname,k.conname`);
    const indexes = await tx.execute(sql`SELECT n.nspname AS schema,c.relname AS table_name,
      ic.relname AS name,pg_get_indexdef(i.indexrelid) AS definition,
      i.indisvalid AS valid,i.indisready AS ready,i.indislive AS live,i.indisreplident AS replica_identity
      FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_class ic ON ic.oid=i.indexrelid
      WHERE n.nspname IN ('public','drizzle') ORDER BY n.nspname,c.relname,ic.relname`);
    const extras = await tx.execute(sql`SELECT 'trigger' AS kind,n.nspname AS schema,c.relname AS table_name,
      t.tgname AS name,pg_get_triggerdef(t.oid) AS definition,t.tgenabled::text AS enabled
      FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('public','drizzle') AND NOT t.tgisinternal
      UNION ALL SELECT 'rule',n.nspname,c.relname,r.rulename,pg_get_ruledef(r.oid),r.ev_enabled::text
      FROM pg_rewrite r JOIN pg_class c ON c.oid=r.ev_class JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('public','drizzle') ORDER BY 1,2,3,4`);
    // Internal FK triggers have generated OID-based names, so compare their
    // semantic identity/enabled state, not names that change across databases.
    const internalTriggers = await tx.execute(sql`SELECT n.nspname AS schema,c.relname AS table_name,
      k.conname AS constraint_name,p.proname AS function,t.tgtype AS type,t.tgenabled AS enabled,
      t.tgdeferrable AS deferrable,t.tginitdeferred AS deferred
      FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_constraint k ON k.oid=t.tgconstraint JOIN pg_proc p ON p.oid=t.tgfoid
      WHERE n.nspname IN ('public','drizzle') AND t.tgisinternal
      ORDER BY n.nspname,c.relname,k.conname,p.proname,t.tgtype`);
    return createHash('sha256').update(JSON.stringify({ tables: tables.rows, columns: columns.rows,
      constraints: constraints.rows, indexes: indexes.rows, extras: extras.rows, internalTriggers: internalTriggers.rows })).digest('hex');
  }, { accessMode: 'read only', isolationLevel: 'repeatable read' });
}
