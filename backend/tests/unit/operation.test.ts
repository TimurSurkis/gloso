import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AuthorizeOperation, ClaimOperation, FinalizeOperation } from '../../src/modules/calls/application/manage-operation.js';
import type { OperationRepository } from '../../src/modules/calls/application/manage-operation.js';
import { OperationError, notificationStatusOf, operationKeyMaterial, validOperationClaim, validOutcome } from '../../src/modules/calls/domain/operation.js';
import type { ClaimResult } from '../../src/modules/calls/domain/operation.js';
import { testPermit } from '../helpers/keyring.js';

const tenantId = randomUUID();
const callId = randomUUID();
const serviceId = randomUUID();
const context = { tenantId, callId };
const startAt = new Date('2026-12-01T09:00:00.000Z');
const endAt = new Date('2026-12-01T10:00:00.000Z');
const booking = { kind: 'BOOKING' as const, serviceId, startAt, endAt, configVersion: '7' };
const claimed: ClaimResult = { status: 'CLAIMED', operationId: randomUUID(), ownerToken: randomUUID(),
  ownerVersion: '0', expiresAt: new Date('2026-12-08T00:00:00.000Z'), operationKind: 'BOOKING',
  providerProfileRef: 'mock', calendarRef: 'mock-calendar-1@example.invalid', externalRef: 'a'.repeat(32), smsRecipient: null };

function repository(): OperationRepository & { claim: ReturnType<typeof vi.fn>; authorize: ReturnType<typeof vi.fn>;
  finalize: ReturnType<typeof vi.fn> } {
  return { claim: vi.fn(async () => claimed), authorize: vi.fn(async () => ({ status: 'AUTHORIZED' as const,
    operationId: randomUUID(), ownerVersion: '1', dispatchAttempt: 1 })),
  authorizeSmsRetry: vi.fn(),
  finalize: vi.fn(async () => ({ status: 'APPLIED' as const, operationStatus: 'COMPLETED' as const,
    handlingState: 'HANDLED' as const })) };
}

describe('operation key material and outcome matrix', () => {
  it('derives a stable booking key from opaque ids and UTC bounds only', () => {
    const first = operationKeyMaterial('BOOKING', callId, booking);
    expect(operationKeyMaterial('BOOKING', callId, { ...booking })).toBe(first);
    expect(first).toContain(serviceId);
    expect(first).toContain(callId);
    expect(first).toContain('2026-12-01T09:00:00.000Z');
    expect(first).not.toContain('slot');
    expect(operationKeyMaterial('BOOKING', callId, { ...booking, startAt: new Date('2026-12-01T09:30:00.000Z'),
      endAt: new Date('2026-12-01T10:30:00.000Z') })).not.toBe(first);
    expect(operationKeyMaterial('RELAY_SMS', callId, { kind: 'RELAY_SMS' }))
      .toBe(operationKeyMaterial('RELAY_SMS', callId, { kind: 'RELAY_SMS' }));
    expect(operationKeyMaterial('RELAY_SMS', callId, { kind: 'RELAY_SMS' })).not.toBe(first);
  });

  it('derives a booking-SMS key only from the confirmed parent id', () => {
    const parent = randomUUID();
    const child = { kind: 'BOOKING_SMS' as const, parentOperationId: parent };
    const first = operationKeyMaterial('BOOKING_SMS', callId, child);
    expect(operationKeyMaterial('BOOKING_SMS', callId, { ...child })).toBe(first);
    expect(first).toContain(parent);
    expect(first).not.toContain(callId);
    expect(first).not.toContain(serviceId);
    expect(operationKeyMaterial('BOOKING_SMS', callId, { kind: 'BOOKING_SMS', parentOperationId: randomUUID() }))
      .not.toBe(first);
  });

  it('rejects mixed kind/claim pairs instead of inventing a key', () => {
    expect(() => operationKeyMaterial('RELAY_SMS', callId, booking)).toThrow(OperationError);
    expect(() => operationKeyMaterial('BOOKING', callId, { kind: 'RELAY_SMS' })).toThrow(OperationError);
    expect(() => operationKeyMaterial('BOOKING_SMS', callId, booking)).toThrow(OperationError);
    expect(() => operationKeyMaterial('BOOKING', callId, { kind: 'BOOKING_SMS', parentOperationId: randomUUID() }))
      .toThrow(OperationError);
  });

  it('accepts only whole-minute UTC-second booking visits up to one day', () => {
    expect(validOperationClaim(booking)).toBe(true);
    expect(validOperationClaim({ ...booking, startAt: new Date('2026-12-01T09:00:00.500Z') })).toBe(false);
    expect(validOperationClaim({ ...booking, endAt: startAt })).toBe(false);
    expect(validOperationClaim({ ...booking, endAt: new Date('2026-12-01T09:00:30.000Z') })).toBe(false);
    expect(validOperationClaim({ ...booking, endAt: new Date('2026-12-02T10:00:00.000Z') })).toBe(false);
    expect(validOperationClaim({ ...booking, configVersion: '01' })).toBe(false);
    expect(validOperationClaim({ ...booking, serviceId: 'not-a-uuid' })).toBe(false);
    expect(validOperationClaim({ kind: 'RELAY_SMS' })).toBe(true);
    expect(validOperationClaim({ kind: 'BOOKING_SMS', parentOperationId: randomUUID() })).toBe(true);
    expect(validOperationClaim({ kind: 'BOOKING_SMS', parentOperationId: 'not-a-uuid' })).toBe(false);
  });

  it('keeps success and failure codes separated per operation kind', () => {
    expect(validOutcome('BOOKING', { status: 'COMPLETED', resultCode: 'BOOKED' })).toBe(true);
    expect(validOutcome('BOOKING', { status: 'COMPLETED', resultCode: 'ACCEPTED_BY_PROVIDER' })).toBe(false);
    expect(validOutcome('RELAY_SMS', { status: 'COMPLETED', resultCode: 'ACCEPTED_BY_PROVIDER' })).toBe(true);
    expect(validOutcome('RELAY_SMS', { status: 'COMPLETED', resultCode: 'BOOKED' })).toBe(false);
    expect(validOutcome('BOOKING_SMS', { status: 'COMPLETED', resultCode: 'ACCEPTED_BY_PROVIDER' })).toBe(true);
    expect(validOutcome('BOOKING_SMS', { status: 'COMPLETED', resultCode: 'BOOKED' })).toBe(false);
    expect(validOutcome('BOOKING', { status: 'FAILED', resultCode: 'SLOT_CONFLICT' })).toBe(true);
    expect(validOutcome('BOOKING', { status: 'FAILED', resultCode: 'NOT_SENT' })).toBe(false);
    expect(validOutcome('RELAY_SMS', { status: 'FAILED', resultCode: 'NOT_SENT' })).toBe(true);
    expect(validOutcome('BOOKING_SMS', { status: 'FAILED', resultCode: 'NOT_SENT' })).toBe(true);
    expect(validOutcome('RELAY_SMS', { status: 'FAILED', resultCode: null })).toBe(true);
    expect(validOutcome('BOOKING', { status: 'UNCERTAIN' })).toBe(true);
  });

  it('projects a child notification status without inventing delivery', () => {
    expect(notificationStatusOf('PENDING', null)).toBe('PENDING');
    expect(notificationStatusOf('COMPLETED', 'ACCEPTED_BY_PROVIDER')).toBe('ACCEPTED_BY_PROVIDER');
    expect(notificationStatusOf('UNCERTAIN', null)).toBe('UNKNOWN');
    expect(notificationStatusOf('FAILED', 'NOT_SENT')).toBe('NOT_SENT');
    expect(notificationStatusOf('FAILED', 'REJECTED_NO_EFFECT')).toBe('FAILED');
    expect(notificationStatusOf('FAILED', null)).toBe('FAILED');
  });
});

describe('operation use cases validate trusted input before the repository', () => {
  it('rejects malformed contexts and claims without touching storage', async () => {
    const operations = repository(); const useCase = new ClaimOperation(operations);
    for (const [badContext, badClaim] of [
      [null, booking], [{ ...context, extra: 'x' }, booking], [{ ...context, tenantId: 'nope' }, booking],
      [context, null], [context, { ...booking, kind: 'OTHER' }], [context, { ...booking, extra: 1 }],
      [context, { ...booking, startAt: '2026-12-01T09:00:00Z' }], [context, { ...booking, configVersion: '07' }],
      [context, { ...booking, startAt: new Date('2026-12-01T09:00:00.500Z') }],
      [context, { kind: 'BOOKING_SMS' }], [context, { kind: 'BOOKING_SMS', parentOperationId: 'nope' }],
      [context, { kind: 'BOOKING_SMS', parentOperationId: randomUUID(), extra: 1 }],
    ] as const) {
      await expect(useCase.execute(badContext, badClaim)).rejects.toMatchObject({ code: 'OPERATION_INVALID' });
    }
    expect(operations.claim).not.toHaveBeenCalled();
  });

  it('passes the validated claim and returns the repository decision', async () => {
    const operations = repository(); const useCase = new ClaimOperation(operations);
    await expect(useCase.execute(context, booking)).resolves.toEqual(claimed);
    expect(operations.claim).toHaveBeenCalledWith(context, booking);
    await expect(useCase.execute(context, { kind: 'RELAY_SMS' })).resolves.toEqual(claimed);
    const child = { kind: 'BOOKING_SMS' as const, parentOperationId: randomUUID() };
    await expect(useCase.execute(context, child)).resolves.toEqual(claimed);
    expect(operations.claim).toHaveBeenCalledWith(context, child);
  });

  it('validates authorize owner fields and optional config version', async () => {
    const operations = repository(); const useCase = new AuthorizeOperation(operations);
    const request = { operationId: randomUUID(), ownerToken: randomUUID(), ownerVersion: '0' };
    await expect(useCase.execute(context, request)).resolves.toMatchObject({ status: 'AUTHORIZED' });
    await expect(useCase.execute(context, { ...request, configVersion: '7' })).resolves.toMatchObject({ status: 'AUTHORIZED' });
    for (const bad of [{ ...request, ownerVersion: '00' }, { ...request, ownerToken: 'x' },
      { ...request, operationId: 'x' }, { ...request, extra: true }]) {
      await expect(useCase.execute(context, bad)).rejects.toMatchObject({ code: 'OPERATION_INVALID' });
    }
  });

  it('accepts only closed outcome shapes before finalize', async () => {
    const operations = repository(); const useCase = new FinalizeOperation(operations);
    const base = { operationId: randomUUID(), ownerToken: randomUUID(), ownerVersion: '1' };
    const permit = testPermit();
    await expect(useCase.execute(context, { ...base, outcome: { status: 'COMPLETED', resultCode: 'BOOKED' } }, permit))
      .resolves.toMatchObject({ status: 'APPLIED' });
    await expect(useCase.execute(context, { ...base, outcome: { status: 'FAILED', resultCode: 'SLOT_CONFLICT' } }, permit))
      .resolves.toMatchObject({ status: 'APPLIED' });
    for (const outcome of [{ status: 'FAILED', resultCode: 'PENDING_VERIFICATION' },
      { status: 'FAILED', resultCode: 'BOOKED' }, { status: 'COMPLETED', resultCode: 'SLOT_CONFLICT' },
      { status: 'DONE' }, { status: 'UNCERTAIN', resultCode: null }]) {
      await expect(useCase.execute(context, { ...base, outcome }, permit))
        .rejects.toMatchObject({ code: 'OPERATION_INVALID' });
    }
  });
});
