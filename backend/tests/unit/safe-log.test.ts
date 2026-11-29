import { describe, expect, it } from 'vitest';
import { createSafeLog } from '../../src/infrastructure/safe-log.js';
import type { BootstrapCode } from '../../src/infrastructure/safe-log.js';

describe('closed bootstrap events', () => {
  it('emits only fixed module/code with no context/error parameters', () => {
    const lines: string[] = [];
    const log = createSafeLog((line) => lines.push(line));
    log('INTERNAL_ERROR');
    log('PII_SENTINEL raw SDK error' as BootstrapCode);
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      { module: 'bootstrap', code: 'INTERNAL_ERROR' },
      { module: 'bootstrap', code: 'INTERNAL_ERROR' },
    ]);
    expect(lines.join('')).not.toContain('PII_SENTINEL');
  });
});
