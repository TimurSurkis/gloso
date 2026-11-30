import { describe, expect, it } from 'vitest';
import { NoDispatchAdapterLocalReadiness } from '../../src/infrastructure/local-readiness.js';
import { testConfig } from '../helpers/config.js';

describe('NoDispatchAdapterLocalReadiness (fail-closed; no invented adapter readiness)', () => {
  it('local readiness for NEW AI admission can never be established without a dispatch-capable adapter', async () => {
    const readiness = new NoDispatchAdapterLocalReadiness(testConfig());
    expect(await readiness.checkAdmission({ tenantId: 'x', mode: 'CALENDAR', configurationComplete: true,
      voiceProfileRef: 'a', agentProfileRef: 'b', calendarProfileRef: 'c', smsProfileRef: 'd' })).toEqual({ status: 'UNAVAILABLE' });
    expect(await readiness.checkAdmission({ tenantId: 'x', mode: 'RELAY', configurationComplete: false,
      voiceProfileRef: null, agentProfileRef: null, calendarProfileRef: null, smsProfileRef: null })).toEqual({ status: 'UNAVAILABLE' });
  });

  it('A-32: constructed only in local mock runtime; production rejected', () => {
    const config = testConfig();
    expect(() => new NoDispatchAdapterLocalReadiness({ ...config, environment: 'production' })).toThrow();
    expect(() => new NoDispatchAdapterLocalReadiness({ ...config, providerMode: 'mock', environment: 'production' })).toThrow();
  });
});
