import { afterEach, describe, expect, it, vi } from 'vitest';
import { MaintenanceLoop } from '../../src/shared/application/maintenance.js';

afterEach(() => vi.useRealTimers());
describe('bounded periodic maintenance lifecycle', () => {
  it.each([0, -1, 2_147_483_648])('rejects invalid timer interval %s', (interval) => {
    expect(() => new MaintenanceLoop(async () => {}, () => {}, interval)).toThrow('MAINTENANCE_CONFIGURATION_INVALID');
  });
  it('runs once per interval, never overlaps, start is idempotent and stop cancels the next run', async () => {
    vi.useFakeTimers();
    let complete = () => {};
    const pending = new Promise<void>((resolve) => { complete = resolve; });
    const run = vi.fn(() => pending);
    const failure = vi.fn();
    const loop = new MaintenanceLoop(run, failure);
    loop.start(); loop.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(run).toHaveBeenCalledTimes(1);
    complete(); await vi.advanceTimersByTimeAsync(0);
    loop.stop(); loop.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(failure).not.toHaveBeenCalled();
  });

  it('fails closed once with no raw exception passed to reporting', async () => {
    vi.useFakeTimers();
    const failure = vi.fn();
    const run = vi.fn(async () => { throw new Error('PII_SENTINEL'); });
    new MaintenanceLoop(run, failure).start();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(failure).toHaveBeenCalledExactlyOnceWith();
  });

  it('does not report an in-flight failure after shutdown', async () => {
    vi.useFakeTimers();
    let fail = (_error: Error) => {};
    const pending = new Promise<void>((_, reject) => { fail = reject; });
    const report = vi.fn();
    const loop = new MaintenanceLoop(() => pending, report);
    loop.start(); await vi.advanceTimersByTimeAsync(60_000); loop.stop();
    fail(new Error('PII_SENTINEL')); await vi.advanceTimersByTimeAsync(0);
    expect(report).not.toHaveBeenCalled();
  });
});
