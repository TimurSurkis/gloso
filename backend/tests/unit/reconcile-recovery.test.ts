import { describe, expect, it, vi } from 'vitest';
import { ReconcileRecovery, UNKNOWN_RECONCILE_DELAYS_MS } from '../../src/modules/bookings/application/reconcile-recovery.js';
import { RecoveryError } from '../../src/modules/bookings/domain/recovery.js';
import type { RecoveryCheckResult, RecoveryGateView } from '../../src/modules/bookings/domain/recovery.js';
import type { RecoveryRepository } from '../../src/modules/bookings/application/recover-booking.js';
import type { RecoveryUnfinished } from '../../src/modules/bookings/application/recover-booking.js';
import type { CheckRecovery, ResolveRecovery } from '../../src/modules/bookings/application/recover-booking.js';
import type { EncryptionPermit } from '../../src/modules/audit/application/ports.js';

const gate: RecoveryGateView = { state: 'RECOVERY_REQUIRED', ownerVersion: '3', operationId: 'op-1' };
const permit: EncryptionPermit = { keyId: 'current', consume() {} };

function checked(observation: 'MATCHED' | 'NOT_FOUND' | 'MISMATCH' | 'UNAVAILABLE' | 'NEVER_AUTHORIZED' | 'TERMINAL_NO_CREATE',
  checkId = 'chk-1'): RecoveryCheckResult {
  const eligibleOutcome = observation === 'MATCHED' ? 'CONFIRMED_CREATED'
    : observation === 'NEVER_AUTHORIZED' || observation === 'TERMINAL_NO_CREATE' ? 'CONFIRMED_NOT_CREATED' : null;
  return { status: 'CHECKED', gate, check: { checkId, observation, eligibleOutcome, validUntil: '2026-12-01T00:05:00.000Z' } };
}

function harness(overrides: {
  checkExecute?: (...args: unknown[]) => Promise<RecoveryCheckResult>;
  resolveExecute?: (...args: unknown[]) => Promise<unknown>;
  currentGate?: () => Promise<RecoveryGateView | null>;
  listUnfinished?: () => Promise<readonly RecoveryUnfinished[]>;
} = {}) {
  const checkExecute = vi.fn(overrides.checkExecute ?? (async () => checked('NOT_FOUND')));
  const resolveExecute = vi.fn(overrides.resolveExecute ?? (async () => ({ status: 'RESOLVED', operationId: 'op-1',
    outcome: 'CONFIRMED_CREATED', gate: { state: 'IDLE', ownerVersion: '4', operationId: null } })));
  const currentGate = vi.fn(overrides.currentGate ?? (async () => gate));
  const listUnfinished = vi.fn(overrides.listUnfinished ?? (async () => []));
  const sleep = vi.fn(async (_ms: number) => {});
  const permitProvider = vi.fn(async () => permit);
  const repository = { currentGate, listUnfinished } as unknown as RecoveryRepository;
  const reconcile = new ReconcileRecovery(
    { execute: checkExecute } as unknown as CheckRecovery,
    { execute: resolveExecute } as unknown as ResolveRecovery,
    repository, permitProvider, sleep);
  return { reconcile, checkExecute, resolveExecute, currentGate, listUnfinished, sleep, permitProvider };
}

describe('ReconcileRecovery (read-only auto reconciliation)', () => {
  it('exposes exactly the immediate / +1s / +3s schedule', () => {
    expect(UNKNOWN_RECONCILE_DELAYS_MS).toEqual([0, 1_000, 3_000]);
  });

  it('makes up to three safe reads with in-memory 0/1s/3s delays when evidence stays insufficient', async () => {
    const { reconcile, checkExecute, sleep, resolveExecute } = harness({ checkExecute: async () => checked('NOT_FOUND') });
    const results = await reconcile.afterUnknown('tenant-1', 'op-1');
    expect(results).toEqual([
      { status: 'INSUFFICIENT', observation: 'NOT_FOUND' },
      { status: 'INSUFFICIENT', observation: 'NOT_FOUND' },
      { status: 'INSUFFICIENT', observation: 'NOT_FOUND' },
    ]);
    expect(checkExecute).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([0, 1_000, 2_000]); // reads at cumulative 0 / +1s / +3s
    expect(resolveExecute).not.toHaveBeenCalled();
  });

  it('stops after immediate check when gate is no longer required', async () => {
    const { reconcile, checkExecute, sleep } = harness({ checkExecute: async () => ({ status: 'NOT_REQUIRED', gate, check: null }) });
    const results = await reconcile.afterUnknown('tenant-1', 'op-1');
    expect(results).toEqual([{ status: 'SKIPPED', reason: 'NOT_REQUIRED' }]);
    expect(checkExecute).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('applies sufficient evidence automatically and stops the sequence', async () => {
    let calls = 0;
    const { reconcile, checkExecute, resolveExecute, sleep } = harness({
      checkExecute: async () => { calls += 1; return checked(calls === 1 ? 'NOT_FOUND' : 'MATCHED'); },
    });
    const results = await reconcile.afterUnknown('tenant-1', 'op-1');
    expect(results.map((r) => r.status)).toEqual(['INSUFFICIENT', 'RESOLVED']);
    expect(checkExecute).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([0, 1_000]); // never reaches +3s
    expect(resolveExecute).toHaveBeenCalledTimes(1);
    expect(resolveExecute.mock.calls[0]?.[1]).toEqual({ owner_version: '3', operation_id: 'op-1',
      check_id: 'chk-1', outcome: 'CONFIRMED_CREATED' });
  });

  it('never applies insufficient observations (MISMATCH/UNAVAILABLE/NOT_FOUND)', async () => {
    const { reconcile, resolveExecute } = harness({ checkExecute: async () => checked('MISMATCH') });
    const results = await reconcile.afterUnknown('tenant-1', 'op-1');
    expect(results.every((r) => r.status === 'INSUFFICIENT')).toBe(true);
    expect(resolveExecute).not.toHaveBeenCalled();
  });

  it('stops on terminal refusal (version conflict) without throwing', async () => {
    const { reconcile, checkExecute, resolveExecute } = harness({
      checkExecute: async () => { throw new RecoveryError('RECOVERY_VERSION_CONFLICT', gate); },
    });
    const results = await reconcile.afterUnknown('tenant-1', 'op-1');
    expect(results).toEqual([{ status: 'STOPPED', code: 'RECOVERY_VERSION_CONFLICT' }]);
    expect(checkExecute).toHaveBeenCalledTimes(1);
    expect(resolveExecute).not.toHaveBeenCalled();
  });

  it('does not auto-resolve when no permit can be reserved', async () => {
    const resolveExecute = vi.fn(async () => { throw new Error('must not reach'); });
    const failing = new ReconcileRecovery(
      { execute: async () => checked('MATCHED') } as unknown as CheckRecovery,
      { execute: resolveExecute } as unknown as ResolveRecovery,
      { currentGate: async () => gate, listUnfinished: async () => [] } as unknown as RecoveryRepository,
      async () => { throw new Error('AUDIT_BUDGET_UNAVAILABLE'); }, async () => {});
    const results = await failing.attemptOnce('tenant-1', 'op-1');
    expect(results).toEqual({ status: 'STOPPED', code: 'DEPENDENCY_UNAVAILABLE' });
    expect(resolveExecute).not.toHaveBeenCalled();
  });

  it('skips when no gate, no operation, or nothing required', async () => {
    expect(await harness({ currentGate: async () => null }).reconcile.attemptOnce('t', 'op-1'))
      .toEqual({ status: 'SKIPPED', reason: 'NO_GATE' });
    expect(await harness({ currentGate: async () => ({ state: 'IDLE', ownerVersion: '1', operationId: null }) })
      .reconcile.attemptOnce('t', 'op-1')).toEqual({ status: 'SKIPPED', reason: 'NOT_REQUIRED' });
    expect(await harness({ currentGate: async () => ({ state: 'RECOVERY_REQUIRED', ownerVersion: '1', operationId: null }) })
      .reconcile.attemptOnce('t', null)).toEqual({ status: 'SKIPPED', reason: 'NO_OPERATION' });
  });

  it('never rejects even if repository reads fail', async () => {
    const { reconcile } = harness({ currentGate: async () => { throw new Error('db down'); } });
    await expect(reconcile.afterUnknown('t', 'op-1')).resolves.toEqual([{ status: 'SKIPPED', reason: 'NO_GATE' }]);
  });
});

describe('ReconcileRecovery.restartPass', () => {
  const unfinished = (over: Partial<RecoveryUnfinished>): RecoveryUnfinished => ({
    tenantId: 't', callId: 'c', operationId: 'op-1', gateState: 'RECOVERY_REQUIRED',
    ownerVersion: '1', leaseUntil: null, operationExpiresAt: '2026-12-02T00:00:00.000Z', ...over });

  it('attempts each unexpired-unfinished op once; schedules live-BUSY at lease end instead of cancelling', async () => {
    const checkExecute = vi.fn(async (..._args: unknown[]) => checked('NOT_FOUND'));
    const sleep = vi.fn(async (_ms: number) => {});
    const listUnfinished = vi.fn(async () => [
      unfinished({ tenantId: 't1', operationId: 'op-a', gateState: 'RECOVERY_REQUIRED' }),
      unfinished({ tenantId: 't2', operationId: 'op-b', gateState: 'BUSY', leaseUntil: new Date(Date.now() + 60_000).toISOString() }),
    ]);
    const reconcile = new ReconcileRecovery(
      { execute: checkExecute } as unknown as CheckRecovery,
      { execute: async () => ({}) } as unknown as ResolveRecovery,
      { currentGate: async () => ({ state: 'RECOVERY_REQUIRED', ownerVersion: '1', operationId: null }),
        listUnfinished } as unknown as RecoveryRepository,
      async () => permit, sleep);
    const results = await reconcile.restartPass();
    // only the non-BUSY-live entry is attempted immediately in the returned results
    expect(results).toHaveLength(1);
    expect(checkExecute.mock.calls[0]?.[1]).toMatchObject({ operation_id: 'op-a' });
    // live-BUSY was scheduled at lease end (sleep ~lease), not cancelled
    expect(sleep).toHaveBeenCalledTimes(1);
    expect((sleep.mock.calls[0]?.[0] ?? 0)).toBeGreaterThan(0);
  });

  it('returns empty when listing fails', async () => {
    const { reconcile } = harness({ listUnfinished: async () => { throw new Error('db'); } });
    await expect(reconcile.restartPass()).resolves.toEqual([]);
  });
});
