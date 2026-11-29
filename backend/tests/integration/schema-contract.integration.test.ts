import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Client } from 'pg';
import { describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/infrastructure/database/migrations.js';
import { withTemporaryPostgres } from '../helpers/temporary-postgres.js';

function blocks(name: string): string[] {
  const text = readFileSync(resolve(import.meta.dirname, '../../../docs/specifications', name), 'utf8');
  return [...text.matchAll(/```sql\n([\s\S]*?)\n```/g)].map((match) => match[1]!);
}

async function catalog(client: Client, schema: string) {
  const columns = await client.query(`SELECT c.relname AS table_name, a.attname AS column_name,
    format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS required,
    pg_get_expr(d.adbin, d.adrelid) AS default_value
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
    WHERE n.nspname=$1 AND c.relkind='r' ORDER BY c.relname,a.attname`, [schema]);
  const constraints = await client.query(`SELECT c.relname AS table_name, k.contype AS type,
    pg_get_constraintdef(k.oid) AS definition, k.convalidated AS validated,
    k.condeferrable AS deferrable, k.condeferred AS deferred
    FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=$1`, [schema]);
  const indexes = await client.query(`SELECT c.relname AS table_name, i.indisunique AS is_unique,
    i.indisvalid AS valid, i.indisready AS ready, am.amname AS method,
    ARRAY(SELECT pg_get_indexdef(i.indexrelid,k,true) FROM generate_series(1,i.indnatts) AS k) AS keys,
    pg_get_expr(i.indpred,i.indrelid) AS predicate
    FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_class ic ON ic.oid=i.indexrelid JOIN pg_am am ON am.oid=ic.relam WHERE n.nspname=$1`, [schema]);
  // PostgreSQL deparses equivalent SQL; only generated object names, schema
  // qualifiers and the equivalent literal-plus regex spelling are ignored.
  const normalize = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)
    .replaceAll('contract_reference.', '').replaceAll('public.', '')
    .replaceAll('\\\\+', '[+]')).sort();
  return { columns: normalize(columns.rows), constraints: normalize(constraints.rows), indexes: normalize(indexes.rows) };
}

describe('migration parity with normative R-01–R-06 SQL', () => {
  it('matches all columns/defaults/checks/composite FKs/unique and partial indexes, not their generated names', async () => {
    await withTemporaryPostgres(async (fixture) => {
      const client = await fixture.connect();
      await runMigrations(client);
      const tenant = blocks('spec-tenant-lifecycle.md');
      const audit = blocks('spec-audit-and-service-state.md');
      const state = blocks('spec-call-operation-state.md');
      const recovery = blocks('spec-booking-recovery.md');
      expect([tenant.length, audit.length, state.length, recovery.length]).toEqual([1, 2, 1, 1]);
      await client.query('CREATE SCHEMA contract_reference');
      await client.query('SET search_path=contract_reference,pg_catalog');
      for (const ddl of [tenant[0], audit[0], state[0], recovery[0], audit[1]]) await client.query(ddl!);
      await client.query('SET search_path=pg_catalog');
      const actual = await catalog(client, 'public');
      const reference = await catalog(client, 'contract_reference');
      expect(new Set(actual.columns.map((row) => (JSON.parse(row) as { table_name: string }).table_name)).size).toBe(14);
      expect(actual).toEqual(reference);
    });
  });
});
