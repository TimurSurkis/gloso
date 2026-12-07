import { createSecretKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { z } from 'zod';
import { AuditError } from '../modules/audit/domain/audit.js';

export const keyFamilies = ['audit', 'idempotency', 'slot', 'relay', 'cursor'] as const;
export type KeyFamily = typeof keyFamilies[number];
export const keyIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const generation = z.object({ id: keyIdSchema, secret_hex: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
const family = z.object({ write_key_id: keyIdSchema, keys: z.array(generation).min(1).max(8) }).strict();
const configSchema = z.object({ audit: family, idempotency: family, slot: family, relay: family, cursor: family }).strict();

/** Snapshot deliberately has no enumerable key material or JSON projection.
 * Methods are infrastructure-only; HTTP/domain never receive this object.
 */
export class KeyringSnapshot {
  #rings = new Map<KeyFamily, Map<string, KeyObject>>();
  #writers = new Map<KeyFamily, string>();

  private constructor() {}

  static parse(raw: string, forbiddenSecrets: readonly string[] = []): KeyringSnapshot {
    try {
      if (Buffer.byteLength(raw, 'utf8') > 16_384) throw new Error();
      const config = configSchema.parse(JSON.parse(raw));
      const materials = new Set(forbiddenSecrets);
      const snapshot = new KeyringSnapshot();
      for (const name of keyFamilies) {
        const value = config[name];
        const ring = new Map<string, KeyObject>();
        for (const key of value.keys) {
          if (ring.has(key.id) || materials.has(key.secret_hex)) throw new Error();
          materials.add(key.secret_hex);
          const bytes = Buffer.from(key.secret_hex, 'hex');
          try { ring.set(key.id, createSecretKey(bytes)); } finally { bytes.fill(0); }
        }
        if (!ring.has(value.write_key_id)) throw new Error();
        snapshot.#rings.set(name, ring);
        snapshot.#writers.set(name, value.write_key_id);
      }
      Object.freeze(snapshot);
      return snapshot;
    } catch {
      throw new AuditError('KEY_CONFIGURATION_INVALID');
    }
  }

  writerId(family: KeyFamily): string { return this.#writers.get(family)!; }
  ids(family: KeyFamily): readonly string[] { return Object.freeze([...this.#rings.get(family)!.keys()]); }
  has(family: KeyFamily, id: string): boolean { return this.#rings.get(family)!.has(id); }
  key(family: KeyFamily, id: string): KeyObject {
    const key = this.#rings.get(family)!.get(id);
    if (key === undefined) throw new AuditError('KEY_CONFIGURATION_INVALID');
    return key;
  }
}

export function readLocalKeyring(env: NodeJS.ProcessEnv, adminTokens: readonly string[]): KeyringSnapshot | undefined {
  if (env.LOCAL_KEYRING_JSON === undefined) return undefined;
  if (!['development', 'test'].includes(env.NODE_ENV ?? 'development') || !['mock', 'twilio'].includes(env.PROVIDER_MODE ?? '')) {
    throw new AuditError('KEY_CONFIGURATION_INVALID');
  }
  return KeyringSnapshot.parse(env.LOCAL_KEYRING_JSON, adminTokens);
}
