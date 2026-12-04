export interface CallState {
  readonly aiState: 'ADMITTED' | 'ACTIVE' | 'END_UNCONFIRMED' | 'ENDED' | 'REJECTED';
  readonly presence: 'UNKNOWN' | 'CONNECTED' | 'NOT_CONNECTED';
  readonly usageState: 'PENDING' | 'SETTLED' | 'NOT_APPLICABLE';
  readonly chargedMinutes: number | null;
  readonly startHour: Date | null;
  readonly endHour: Date | null;
}

export interface CallLifecycleBinding {
  readonly profileRef: string;
  readonly callRef: string;
  readonly aiRef: string;
}

/** Internal normalized facts. Seconds have already been rounded in memory;
 * exact instants are used for validation only, never persisted by this type.
 */
export type AiFact = { type: 'CONNECTED'; startedAt: Date }
  | { type: 'END_UNCONFIRMED' }
  | { type: 'ENDED'; presence: 'UNKNOWN' | 'CONNECTED' | 'NOT_CONNECTED'; startedAt: Date | null;
    endedAt: Date | null; minutes: number | null };

export class CallLifecycleError extends Error {
  constructor(readonly code: 'CALL_FACTS_INVALID' | 'CALL_STATE_INVALID' | 'CALL_LIFECYCLE_FAILED') {
    super(code); this.name = 'CallLifecycleError';
  }
}

export const utcHour = (date: Date): Date => new Date(Math.floor(date.getTime() / 3_600_000) * 3_600_000);
const differs = (a: Date | null, b: Date | null) => a !== null && b !== null && a.getTime() !== b.getTime();

export function mergeAiFact(previous: CallState, fact: AiFact, now: Date): CallState | 'FINAL_CONFLICT' | 'REJECTED' {
  if ([previous.startHour, previous.endHour].some((date) => date !== null
    && (!Number.isFinite(date.getTime()) || date.getTime() % 3_600_000 !== 0))) throw new CallLifecycleError('CALL_STATE_INVALID');
  if (previous.aiState === 'REJECTED') return 'REJECTED';
  if (fact.type === 'END_UNCONFIRMED') {
    return previous.aiState === 'ENDED' ? previous : { ...previous, aiState: 'END_UNCONFIRMED' };
  }
  const start = fact.startedAt;
  const end = fact.type === 'ENDED' ? fact.endedAt : null;
  if ((start !== null && (!Number.isFinite(start.getTime()) || start > now))
    || (end !== null && (!Number.isFinite(end.getTime()) || end > now))
    || (start !== null && end !== null && end < start)) throw new CallLifecycleError('CALL_FACTS_INVALID');
  const startHour = start === null ? null : utcHour(start);
  const endHour = end === null ? null : utcHour(end);
  const presence = fact.type === 'CONNECTED' ? 'CONNECTED' : fact.presence;
  const minutes = fact.type === 'ENDED' ? fact.minutes : null;
  if (fact.type === 'ENDED' && ((fact.presence === 'CONNECTED' && start === null)
    || (fact.presence === 'NOT_CONNECTED' && (start !== null || minutes !== 0))
    || (fact.presence === 'UNKNOWN' && (start !== null || minutes !== null))
    || (minutes !== null && (!Number.isInteger(minutes) || minutes < 0 || minutes > 2_147_483_647)))) {
    throw new CallLifecycleError('CALL_FACTS_INVALID');
  }
  if ((presence !== 'UNKNOWN' && previous.presence !== 'UNKNOWN' && presence !== previous.presence)
    || differs(previous.startHour, startHour) || differs(previous.endHour, endHour)
    || (previous.usageState === 'SETTLED' && minutes !== null && minutes !== previous.chargedMinutes)) return 'FINAL_CONFLICT';
  const nextStart = previous.startHour ?? startHour;
  const nextEnd = previous.endHour ?? endHour;
  if (nextStart !== null && nextEnd !== null && nextEnd < nextStart) return 'FINAL_CONFLICT';
  return {
    aiState: fact.type === 'ENDED' || previous.aiState === 'ENDED' ? 'ENDED'
      : previous.aiState === 'END_UNCONFIRMED' ? 'END_UNCONFIRMED' : 'ACTIVE',
    presence: previous.presence === 'UNKNOWN' ? presence : previous.presence,
    usageState: minutes === null ? previous.usageState : 'SETTLED',
    chargedMinutes: minutes ?? previous.chargedMinutes,
    startHour: nextStart, endHour: nextEnd,
  };
}
