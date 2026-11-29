import { describe, expect, it } from 'vitest';
import { authenticateAdmin } from '../../src/http/admin-auth.js';
import { newToken } from '../helpers/config.js';

describe('separate Admin Bearer boundary', () => {
  it('checks both configured generations and rejects another token', () => {
    const active = newToken();
    const previous = newToken();
    expect(authenticateAdmin(`Bearer ${active}`, [active, previous])).toBe(true);
    expect(authenticateAdmin(`Bearer ${previous}`, [active, previous])).toBe(true);
    expect(authenticateAdmin(`Bearer ${newToken()}`, [active, previous])).toBe(false);
  });

  it.each([undefined, '', 'Bearer short', 'Basic secret', 'Bearer ', 'bearer secret', 'Bearer not-hex'])('rejects malformed authorization %s', (value) => {
    expect(authenticateAdmin(value, [newToken()])).toBe(false);
  });

  it('does not accept a token with extra whitespace or an unconfigured generation', () => {
    const token = newToken();
    expect(authenticateAdmin(`Bearer ${token} `, [token])).toBe(false);
    expect(authenticateAdmin(`Bearer ${token}`, [])).toBe(false);
  });
});
