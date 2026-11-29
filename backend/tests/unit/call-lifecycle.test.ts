import { describe, expect, it, vi } from 'vitest';
import { aiMinutes } from '../../src/modules/access/domain/ai-minutes.js';
import { auditOutcome } from '../../src/modules/audit/domain/outcome.js';
import { mergeAiFact } from '../../src/modules/calls/domain/lifecycle.js';
import type { CallState } from '../../src/modules/calls/domain/lifecycle.js';
import { ApplyAiFacts } from '../../src/modules/calls/application/apply-ai-facts.js';
import type { CallFactsRepository } from '../../src/modules/calls/application/apply-ai-facts.js';
import { randomUUID } from 'node:crypto';
import { testPermit } from '../helpers/keyring.js';

const base: CallState = { aiState: 'ADMITTED', presence: 'UNKNOWN', usageState: 'PENDING', chargedMinutes: null, startHour: null, endHour: null };
const start = new Date('2026-11-29T12:59:00Z');
const end = new Date('2026-11-29T13:01:00Z');
const now = new Date('2026-11-29T14:00:00Z');

describe('AI usage and monotone call facts', () => {
  it.each([[0, 0], [-0, 0], [Number.MIN_VALUE, 1], [0.1, 1], [1, 1], [60, 1], [61, 2], [180, 3]])('rounds verified %s seconds to %s minutes', (seconds, minutes) => {
    expect(aiMinutes(seconds)).toBe(minutes);
  });
  it.each([-1, NaN, Infinity, 2_147_483_647 * 60 + 1])('rejects invalid duration %s without inventing usage', (value) => {
    expect(() => aiMinutes(value)).toThrow(/^AI_DURATION_INVALID$/);
  });
  it('keeps unknown duration pending, zero distinct, and never regresses a proven end', () => {
    const pending = mergeAiFact(base, { type: 'ENDED', presence: 'CONNECTED', startedAt: start, endedAt: end, minutes: null }, now) as CallState;
    expect(pending).toMatchObject({ aiState: 'ENDED', usageState: 'PENDING', chargedMinutes: null });
    const zero = mergeAiFact(pending, { type: 'ENDED', presence: 'CONNECTED', startedAt: start, endedAt: end, minutes: 0 }, now) as CallState;
    expect(zero).toMatchObject({ aiState: 'ENDED', usageState: 'SETTLED', chargedMinutes: 0 });
    expect(mergeAiFact(zero, { type: 'CONNECTED', startedAt: start }, now)).toEqual(zero);
    expect(mergeAiFact(zero, { type: 'END_UNCONFIRMED' }, now)).toBe(zero);
    expect(mergeAiFact(zero, { type: 'ENDED', presence: 'NOT_CONNECTED', startedAt: null, endedAt: end, minutes: 0 }, now)).toBe('FINAL_CONFLICT');
  });
  it('compares only persisted hours/minutes, not discarded exact seconds/timestamps', () => {
    const settled = mergeAiFact(base, { type: 'ENDED', presence: 'CONNECTED', startedAt: start, endedAt: end, minutes: aiMinutes(59) }, now) as CallState;
    expect(mergeAiFact(settled, { type: 'ENDED', presence: 'CONNECTED', startedAt: start, endedAt: end, minutes: aiMinutes(60) }, now)).toEqual(settled);
    expect(mergeAiFact(settled, { type: 'ENDED', presence: 'CONNECTED', startedAt: start, endedAt: end, minutes: aiMinutes(61) }, now)).toBe('FINAL_CONFLICT');
    expect(mergeAiFact(settled, { type: 'CONNECTED', startedAt: new Date('2026-11-29T11:00:00Z') }, now)).toBe('FINAL_CONFLICT');
  });
  it('does not estimate seconds from known bounds, or return uncertainty to ACTIVE from an old connected event', () => {
    const uncertain = mergeAiFact(base, { type: 'END_UNCONFIRMED' }, now) as CallState;
    expect(mergeAiFact(uncertain, { type: 'CONNECTED', startedAt: start }, now)).toMatchObject({ aiState: 'END_UNCONFIRMED' });
    expect(mergeAiFact(base, { type: 'ENDED', presence: 'CONNECTED', startedAt: start, endedAt: end, minutes: null }, now)).toMatchObject({ chargedMinutes: null });
    expect(() => mergeAiFact(base, { type: 'ENDED', presence: 'CONNECTED', startedAt: end, endedAt: start, minutes: 1 }, now)).toThrow('CALL_FACTS_INVALID');
    expect(() => mergeAiFact(base, { type: 'CONNECTED', startedAt: new Date(now.getTime() + 1) }, now)).toThrow('CALL_FACTS_INVALID');
  });
  it('rejects free-form/LLM fields before any repository/crypto work', async () => {
    const apply = vi.fn(); const useCase = new ApplyAiFacts({ apply });
    await expect(useCase.execute({ tenantId: randomUUID(), callId: randomUUID() },
      { type: 'CONNECTED', startedAt: start, name: 'PII_SENTINEL' }, testPermit())).rejects.toThrow(/^CALL_FACTS_INVALID$/);
    await expect(useCase.execute({ tenantId: randomUUID(), callId: randomUUID() },
      { type: 'ENDED', presence: 'UNKNOWN', endedAt: end, aiSeconds: 0 }, testPermit())).rejects.toThrow(/^CALL_FACTS_INVALID$/);
    expect(apply).not.toHaveBeenCalled();
  });
  it.each([new Date(NaN), start])('fails closed on invalid/non-hour persisted timestamp %s', (startHour) => {
    expect(() => mergeAiFact({ ...base, startHour }, { type: 'END_UNCONFIRMED' }, now)).toThrow(/^CALL_STATE_INVALID$/);
  });
  it('snapshots input dates before repository lock waits', async () => {
    const startedAt = new Date(start); const endedAt = new Date(end);
    const apply = vi.fn<CallFactsRepository['apply']>(async () => ({ status: 'APPLIED' }));
    const useCase = new ApplyAiFacts({ apply });
    const pending = useCase.execute({ tenantId: randomUUID(), callId: randomUUID() },
      { type: 'ENDED', presence: 'CONNECTED', startedAt, endedAt, aiSeconds: 61 }, testPermit());
    startedAt.setTime(0); endedAt.setTime(0);
    await pending;
    expect(apply.mock.calls[0]?.[1]).toEqual({ type: 'ENDED', presence: 'CONNECTED', startedAt: start, endedAt: end, minutes: 2 });
  });
});

describe('audit result priority, independent of call usage', () => {
  it('preserves BOOKING success despite child failure; unknown primary overrides earlier failure, not success', () => {
    expect(auditOutcome([{ kind: 'BOOKING', status: 'COMPLETED' }, { kind: 'BOOKING_SMS', status: 'FAILED' }])).toBe('BOOKING_CREATED');
    expect(auditOutcome([{ kind: 'BOOKING', status: 'FAILED' }, { kind: 'RELAY_SMS', status: 'UNCERTAIN' }])).toBeNull();
    expect(auditOutcome([{ kind: 'RELAY_SMS', status: 'COMPLETED' }])).toBe('RELAY_SENT');
    expect(auditOutcome([{ kind: 'BOOKING', status: 'FAILED' }])).toBe('ERROR');
    expect(auditOutcome([{ kind: 'BOOKING_SMS', status: 'FAILED' }])).toBeNull();
    expect(auditOutcome([])).toBeNull();
  });
});
