import { untilAborted } from './local-voice-deadline.js';

type OperationKind = 'BOOKING' | 'RELAY';
type ToolsResponse = { status: number; body: unknown };

export type ModelFailurePrompt =
  | 'BOOKING_CONFIRMED'
  | 'BOOKING_NOT_CREATED'
  | 'RELAY_ACCEPTED'
  | 'RELAY_NOT_ACCEPTED'
  | 'OUTCOME_UNKNOWN_CHECK_WITH_WORKSHOP'
  | 'TECHNICAL_FAILURE';

const unknownOutcome = 'OUTCOME_UNKNOWN_CHECK_WITH_WORKSHOP';

function operationPrompt(kind: OperationKind, response: ToolsResponse): ModelFailurePrompt {
  const { status, body } = response;
  if (status !== 200 || typeof body !== 'object' || body === null || !('status' in body)) return unknownOutcome;
  if (kind === 'BOOKING') {
    if (body.status === 'BOOKED') return 'BOOKING_CONFIRMED';
    if (body.status === 'BOOKING_FAILED' || body.status === 'SLOT_CONFLICT' || body.status === 'STALE_SLOT'
      || body.status === 'CALENDAR_UNAVAILABLE_BEFORE_CREATE') return 'BOOKING_NOT_CREATED';
  } else {
    if (body.status === 'RELAY_ACCEPTED_BY_PROVIDER' && 'visit_confirmed' in body
      && body.visit_confirmed === false) return 'RELAY_ACCEPTED';
    if (body.status === 'RELAY_FAILED') return 'RELAY_NOT_ACCEPTED';
  }
  // Replay can describe a previous request; it does not prove that the current
  // arguments were acted on. HTTP 200 on its own does not prove success either.
  return unknownOutcome;
}

/** Call-scoped D-088 fallback. The operation has already been dispatched by the caller. */
export function createLocalVoiceModelFailure(input: {
  operation?: { kind: OperationKind; result: Promise<ToolsResponse> };
  deadlineAt: number;
  maxWaitMs: number;
  playbackReserveMs: number;
  disconnected: AbortSignal;
  /** Resolves after the local prompt has played, not merely after synthesis. */
  play: (prompt: ModelFailurePrompt, signal: AbortSignal) => Promise<void>;
  hangUp: () => void;
}) {
  const { operation, deadlineAt, maxWaitMs, playbackReserveMs, disconnected } = input;
  let settled: ModelFailurePrompt | undefined;
  // Only observe the response. A speech timeout/disconnect must not cancel the
  // backend operation or affect its normal persistence and reconciliation.
  const result = operation?.result.then((response) => operationPrompt(operation.kind, response))
    .catch((): ModelFailurePrompt => unknownOutcome)
    .then((prompt) => { settled = prompt; return prompt; });

  async function selectPrompt(signal: AbortSignal): Promise<ModelFailurePrompt> {
    if (result === undefined) return 'TECHNICAL_FAILURE';
    if (settled !== undefined) return settled;
    const wait = Math.min(maxWaitMs, deadlineAt - Date.now() - playbackReserveMs);
    if (wait <= 0) return unknownOutcome;

    const waitEnded = new AbortController();
    const timer = setTimeout(() => waitEnded.abort(), wait);
    try {
      return await untilAborted(result, AbortSignal.any([signal, waitEnded.signal])) ?? unknownOutcome;
    } finally { clearTimeout(timer); }
  }

  async function finish() {
    if (disconnected.aborted) return;
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      input.hangUp();
      return;
    }

    const callEnded = new AbortController();
    const signal = AbortSignal.any([disconnected, callEnded.signal]);
    const timer = setTimeout(() => callEnded.abort(), remaining);
    try {
      const prompt = await selectPrompt(signal);
      if (!signal.aborted && Date.now() < deadlineAt) {
        await untilAborted(input.play(prompt, signal).catch(() => undefined), signal);
      }
    } finally {
      clearTimeout(timer);
      callEnded.abort();
      if (!disconnected.aborted) input.hangUp();
    }
  }

  let fallback: Promise<void> | undefined;
  return { onModelUnavailable: () => fallback ??= Promise.resolve().then(finish) };
}
