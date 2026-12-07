export interface SipProbeConfig {
  readonly number: string;
  readonly username: string;
  readonly password: string;
  readonly proxyHost?: string;
  readonly proxyPort?: number;
  readonly manualFinish?: boolean;
  readonly recoverSip?: boolean;
}

const terminalStatuses = new Set(['completed', 'busy', 'canceled', 'failed', 'no-answer']);
export const sipTimeLimitSeconds = 180;

export function createSipObservation(parentSid: string, offeredAt: number, expiresAt: number,
  report: (code: string) => void, ignoreTerminal = false) {
  let childSid: string | undefined;
  const events = new Map<'initiated' | 'answered' | 'terminal',
    { status: string; sequence: number; occurredAt: number; duration: number | undefined }>();

  function observe(fields: ReadonlyMap<string, string>) {
    const reject = (reason: string): false => {
      report(`SIP_CALLBACK_${reason}`);
      return false;
    };
    const sid = fields.get('CallSid') ?? '';
    if (Date.now() >= expiresAt || fields.get('ParentCallSid') !== parentSid || sid === parentSid
      || !/^CA[a-fA-F0-9]{32}$/.test(sid) || (childSid !== undefined && childSid !== sid)) {
      return reject('CALL_NOT_BOUND');
    }

    // Only these three progress events are requested on the single SIP leg.
    const status = fields.get('CallStatus') ?? '';
    const rawSequence = fields.get('SequenceNumber') ?? '';
    const phase = status === 'initiated' ? 'initiated' : status === 'in-progress' ? 'answered'
      : terminalStatuses.has(status) ? 'terminal' : undefined;
    if (fields.get('CallbackSource') !== 'call-progress-events'
      || !phase || !/^\d{1,6}$/.test(rawSequence)) return reject('EVENT_INVALID');

    const occurredAt = Date.parse(fields.get('Timestamp') ?? '');
    if (!Number.isFinite(occurredAt) || occurredAt < offeredAt - 1_000 || occurredAt > expiresAt) {
      return reject('TIMESTAMP_INVALID');
    }
    const rawDuration = fields.get('CallDuration') ?? '';
    const duration = status === 'completed' && /^\d{1,6}$/.test(rawDuration) ? Number(rawDuration) : undefined;
    const sequence = Number(rawSequence);
    const previous = events.get(phase);
    if (previous) {
      return (previous.status === status && previous.sequence === sequence
        && previous.occurredAt === occurredAt && previous.duration === duration)
        || reject('CONFLICT');
    }
    const phaseOrder = ['initiated', 'answered', 'terminal'];
    for (const [otherPhase, event] of events) {
      const earlier = phaseOrder.indexOf(phase) < phaseOrder.indexOf(otherPhase);
      if (earlier ? sequence >= event.sequence || occurredAt > event.occurredAt
        : sequence <= event.sequence || occurredAt < event.occurredAt) return reject('CONFLICT');
    }

    if (ignoreTerminal && phase === 'terminal') {
      // Exercise loss after transport and correlation checks, without retaining terminal facts.
      report('SIP_RECOVERY_TERMINAL_IGNORED');
      return true;
    }

    childSid = sid;
    events.set(phase, { status, sequence, occurredAt, duration });
    if (phase === 'initiated') {
      report('SIP_INITIATED');
    } else if (phase === 'answered') {
      report('SIP_ANSWERED');
    } else {
      report(`SIP_TERMINAL_${status.toUpperCase().replace('-', '_')}`);
      if (status === 'completed') report(duration === undefined ? 'SIP_DURATION_UNAVAILABLE' : `SIP_CALL_SECONDS_${duration}`);
    }
    const answered = events.get('answered');
    const completed = events.get('terminal');
    if (answered && completed?.status === 'completed' && phase !== 'initiated') {
      report(`SIP_ANSWER_TO_END_SECONDS_${(completed.occurredAt - answered.occurredAt) / 1_000}`);
    }
    return true;
  }

  return {
    observe,
    answeredLeg() {
      const answered = events.get('answered');
      if (!childSid || !answered) return undefined;
      return { childSid, answeredAt: answered.occurredAt };
    },
    completedLeg() {
      const answered = events.get('answered');
      const terminal = events.get('terminal');
      if (!childSid || !answered || terminal?.status !== 'completed') return undefined;
      return { childSid, answeredAt: answered.occurredAt, endedAt: terminal.occurredAt };
    },
    isActive() {
      const answered = events.get('answered');
      return answered !== undefined && !events.has('terminal')
        && Date.now() < Math.min(expiresAt, answered.occurredAt + sipTimeLimitSeconds * 1_000);
    },
  };
}
