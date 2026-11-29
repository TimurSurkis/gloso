import { describe, expect, it, vi } from 'vitest';
import { StartupCoordinator } from '../../src/shared/application/startup.js';
import type { StartupChecks } from '../../src/shared/application/startup.js';

function checks() {
  return { verifyDatabase: vi.fn(async () => {}), verifySchema: vi.fn(async () => {}), cleanupExpired: vi.fn(async () => {}) };
}

describe('startup barrier (not a migration runner)', () => {
  it('is false until every real startup check has completed, in order', async () => {
    const startup = new StartupCoordinator();
    const steps: string[] = [];
    expect(startup.isReady()).toBe(false);
    await startup.initialize({
      verifyDatabase: async () => { steps.push('database'); expect(startup.isReady()).toBe(false); },
      verifySchema: async () => { steps.push('schema'); expect(startup.isReady()).toBe(false); },
      cleanupExpired: async () => { steps.push('cleanup'); expect(startup.isReady()).toBe(false); },
    });
    expect(steps).toEqual(['database', 'schema', 'cleanup']);
    expect(startup.isReady()).toBe(true);
  });

  it.each(['verifyDatabase', 'verifySchema', 'cleanupExpired'] as const)('fails closed on %s without retaining the raw error', async (step) => {
    const startup = new StartupCoordinator();
    const tasks = checks();
    tasks[step].mockRejectedValue(new Error('PII_SENTINEL driver credential'));
    await expect(startup.initialize(tasks)).rejects.toThrow(/^STARTUP_FAILED$/);
    expect(startup.isReady()).toBe(false);
  });

  it('initializes only once, including concurrent callers', async () => {
    const startup = new StartupCoordinator();
    const tasks = checks();
    await Promise.all([startup.initialize(tasks), startup.initialize(tasks)]);
    expect(tasks.verifyDatabase).toHaveBeenCalledTimes(1);
    expect(tasks.cleanupExpired).toHaveBeenCalledTimes(1);
  });

  it('never returns to READY when shutdown races with cleanup', async () => {
    const startup = new StartupCoordinator();
    let finish = () => {};
    const cleanup = new Promise<void>((resolve) => { finish = resolve; });
    let enter = () => {};
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const tasks: StartupChecks = {
      verifyDatabase: async () => {},
      verifySchema: async () => {},
      cleanupExpired: async () => { enter(); await cleanup; },
    };
    const pending = startup.initialize(tasks);
    await entered;
    startup.stop();
    finish();
    await pending;
    expect(startup.isReady()).toBe(false);
  });

  it('does not run checks after shutdown', async () => {
    const startup = new StartupCoordinator();
    const tasks = checks();
    startup.stop();
    await startup.initialize(tasks);
    expect(tasks.verifyDatabase).not.toHaveBeenCalled();
    expect(startup.isReady()).toBe(false);
  });
});
