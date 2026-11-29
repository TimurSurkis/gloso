import { describe, expect, it } from 'vitest';
import { KeyringSnapshot, readLocalKeyring } from '../../src/infrastructure/keyring.js';
import { keyringConfig } from '../helpers/keyring.js';

describe('bounded independent secret key snapshots', () => {
  it('has exactly one configured writer per family and no JSON-visible secrets', () => {
    const config = keyringConfig();
    const snapshot = KeyringSnapshot.parse(JSON.stringify(config));
    expect(snapshot.writerId('audit')).toBe('current');
    expect(snapshot.ids('slot')).toEqual(['current']);
    expect(snapshot.key('audit', 'current').symmetricKeySize).toBe(32);
    expect(JSON.stringify(snapshot)).toBe('{}');
    config.audit.keys[0]!.secret_hex = '0'.repeat(64);
    expect(snapshot.key('audit', 'current').export().toString('hex')).not.toBe('0'.repeat(64));
    expect(() => snapshot.key('audit', 'missing')).toThrow(/^KEY_CONFIGURATION_INVALID$/);
  });

  it.each(['bad-json', 'oversize', 'missing-family', 'extra-field', 'bad-id', 'bad-secret', 'duplicate-id', 'duplicate-material', 'cross-family', 'missing-writer', 'too-many', 'admin-reuse'])
    ('rejects %s with no input values or nested parser/crypto error', (mutation) => {
      const config = keyringConfig();
      let raw: string;
      if (mutation === 'bad-id') config.audit.keys[0]!.id = 'PII_SENTINEL';
      if (mutation === 'bad-secret') config.audit.keys[0]!.secret_hex = 'PII_SENTINEL';
      if (mutation === 'duplicate-id') config.audit.keys.push({ ...config.audit.keys[0]! });
      if (mutation === 'duplicate-material') config.audit.keys.push({ ...config.audit.keys[0]!, id: 'other' });
      if (mutation === 'cross-family') config.slot.keys[0]!.secret_hex = config.audit.keys[0]!.secret_hex;
      if (mutation === 'missing-writer') config.audit.write_key_id = 'missing';
      if (mutation === 'too-many') config.audit.keys = Array.from({ length: 9 }, () => config.audit.keys[0]!);
      raw = JSON.stringify(config);
      if (mutation === 'bad-json') raw = 'PII_SENTINEL';
      if (mutation === 'oversize') raw = ' '.repeat(16_385);
      if (mutation === 'missing-family') { const parsed = JSON.parse(raw) as Record<string, unknown>; delete parsed.cursor; raw = JSON.stringify(parsed); }
      if (mutation === 'extra-field') raw = JSON.stringify({ ...config, PII_SENTINEL: true });
      try {
        KeyringSnapshot.parse(raw, mutation === 'admin-reuse' ? [config.audit.keys[0]!.secret_hex] : []);
        expect.unreachable();
      } catch (error: unknown) {
        expect(error).toMatchObject({ message: 'KEY_CONFIGURATION_INVALID' });
        expect(error).not.toHaveProperty('cause');
        expect(String(error)).not.toContain('PII_SENTINEL');
      }
    });

  it('requires explicit local/mock mode, never picks provider secrets as defaults', () => {
    const raw = JSON.stringify(keyringConfig());
    expect(readLocalKeyring({}, [])).toBeUndefined();
    expect(() => readLocalKeyring({ NODE_ENV: 'production', PROVIDER_MODE: 'mock', LOCAL_KEYRING_JSON: raw }, [])).toThrow('KEY_CONFIGURATION_INVALID');
    expect(() => readLocalKeyring({ NODE_ENV: 'test', PROVIDER_MODE: 'live', LOCAL_KEYRING_JSON: raw }, [])).toThrow('KEY_CONFIGURATION_INVALID');
    expect(readLocalKeyring({ NODE_ENV: 'test', PROVIDER_MODE: 'mock', LOCAL_KEYRING_JSON: raw }, [])).toBeInstanceOf(KeyringSnapshot);
  });
});
