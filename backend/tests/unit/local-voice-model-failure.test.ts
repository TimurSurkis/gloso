import { afterEach, expect, it, vi } from 'vitest';
import { createLocalVoiceModelDialogue } from '../../src/infrastructure/local-voice-model-dialogue.js';
import { createLocalVoiceModelFailure, type ModelFailurePrompt } from '../../src/infrastructure/local-voice-model-failure.js';

type Operation = NonNullable<Parameters<typeof createLocalVoiceModelFailure>[0]['operation']>;
type Response = Awaited<Operation['result']>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function localCall(operation?: Operation, remainingMs = 10_000) {
  const disconnected = new AbortController();
  const playback = deferred<void>();
  const play = vi.fn((_prompt: ModelFailurePrompt, _signal: AbortSignal) => playback.promise);
  const hangUp = vi.fn();
  const fallback = createLocalVoiceModelFailure({
    ...(operation ? { operation } : {}),
    deadlineAt: Date.now() + remainingMs,
    maxWaitMs: 2000,
    playbackReserveMs: 1000,
    disconnected: disconnected.signal,
    play,
    hangUp,
  });
  return { fallback, play, hangUp, playback, disconnected };
}

afterEach(() => vi.useRealTimers());

it.each([
  ['BOOKING', { status: 'BOOKED', notification_status: 'FAILED' }, 'BOOKING_CONFIRMED'],
  ['RELAY', { status: 'RELAY_ACCEPTED_BY_PROVIDER', visit_confirmed: false }, 'RELAY_ACCEPTED'],
  ['BOOKING', { status: 'BOOKING_FAILED' }, 'BOOKING_NOT_CREATED'],
  ['RELAY', { status: 'RELAY_FAILED' }, 'RELAY_NOT_ACCEPTED'],
  ['BOOKING', { status: 'PENDING_VERIFICATION' }, 'OUTCOME_UNKNOWN_CHECK_WITH_WORKSHOP'],
  ['RELAY', { status: 'OPERATION_REPLAY', operation_status: 'COMPLETED', result_code: 'ACCEPTED_BY_PROVIDER' },
    'OUTCOME_UNKNOWN_CHECK_WITH_WORKSHOP'],
] as const)('plays the local %s outcome for %o and hangs up after playback', async (kind, body, prompt) => {
  vi.useFakeTimers();
  const { fallback, play, hangUp, playback } = localCall({ kind, result: Promise.resolve({ status: 200, body }) });
  const handling = fallback.onModelUnavailable();
  expect(fallback.onModelUnavailable()).toBe(handling);
  await vi.advanceTimersByTimeAsync(0);

  expect(play).toHaveBeenCalledExactlyOnceWith(prompt, expect.any(AbortSignal));
  expect(hangUp).not.toHaveBeenCalled();
  playback.resolve();
  await handling;
  expect(hangUp).toHaveBeenCalledOnce();
});

it('waits briefly for the one operation already in flight after a silent model times out', async () => {
  vi.useFakeTimers();
  const operation = deferred<Response>();
  const dispatch = vi.fn(() => operation.promise);
  const { fallback, play, hangUp, playback } = localCall({ kind: 'BOOKING', result: dispatch() });
  const model = vi.fn((_messages: unknown, _signal: AbortSignal) => deferred<string>().promise);
  const dialogue = createLocalVoiceModelDialogue(model, {
    requestTimeoutMs: 500,
    onModelUnavailable: fallback.onModelUnavailable,
  });
  const turn = dialogue.submit({ transcript: 'Samochód nie odpala.', known: {} });

  await vi.advanceTimersByTimeAsync(500);
  expect(model.mock.calls[0]![1].aborted).toBe(true);
  expect(play).not.toHaveBeenCalled();
  await expect(dialogue.submit({ transcript: 'Piszczą hamulce.', known: {} })).resolves.toEqual({ kind: 'CLOSED' });
  await vi.advanceTimersByTimeAsync(250);
  operation.resolve({ status: 200, body: { status: 'BOOKED', notification_status: 'FAILED' } });
  await vi.advanceTimersByTimeAsync(0);
  expect(play).toHaveBeenCalledExactlyOnceWith('BOOKING_CONFIRMED', expect.any(AbortSignal));
  expect(hangUp).not.toHaveBeenCalled();

  playback.resolve();
  await expect(turn).resolves.toEqual({ kind: 'MODEL_UNAVAILABLE' });
  expect(model).toHaveBeenCalledOnce();
  expect(dispatch).toHaveBeenCalledOnce();
  expect(hangUp).toHaveBeenCalledOnce();
});

it.each([
  { remainingMs: 10_000, waitMs: 2000 },
  { remainingMs: 1600, waitMs: 600 },
])('uses the shorter wait ($waitMs ms) and ignores a late backend success in the voice flow', async ({ remainingMs, waitMs }) => {
  vi.useFakeTimers();
  const operation = deferred<Response>();
  const normalBackendCompletion = vi.fn();
  void operation.promise.then(normalBackendCompletion);
  const { fallback, play, hangUp, playback } = localCall({ kind: 'RELAY', result: operation.promise }, remainingMs);
  const handling = fallback.onModelUnavailable();

  await vi.advanceTimersByTimeAsync(waitMs - 1);
  expect(play).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(play).toHaveBeenCalledExactlyOnceWith('OUTCOME_UNKNOWN_CHECK_WITH_WORKSHOP', expect.any(AbortSignal));
  playback.resolve();
  await handling;
  expect(hangUp).toHaveBeenCalledOnce();

  const late = { status: 200, body: { status: 'RELAY_ACCEPTED_BY_PROVIDER', visit_confirmed: false } };
  operation.resolve(late);
  await vi.advanceTimersByTimeAsync(0);
  expect(normalBackendCompletion).toHaveBeenCalledExactlyOnceWith(late);
  expect(play).toHaveBeenCalledOnce();
  expect(hangUp).toHaveBeenCalledOnce();
});

it('ends at the call deadline even if local playback never acknowledges completion', async () => {
  vi.useFakeTimers();
  const { fallback, play, hangUp } = localCall(undefined, 1400);
  const handling = fallback.onModelUnavailable();
  await vi.advanceTimersByTimeAsync(0);
  expect(play).toHaveBeenCalledExactlyOnceWith('TECHNICAL_FAILURE', expect.any(AbortSignal));
  expect(hangUp).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1400);
  await handling;
  expect(play.mock.calls[0]![1].aborted).toBe(true);
  expect(hangUp).toHaveBeenCalledOnce();
});

it('stops waiting when the caller disconnects without playing or hanging up again', async () => {
  vi.useFakeTimers();
  const operation = deferred<Response>();
  const { fallback, play, hangUp, disconnected } = localCall({ kind: 'BOOKING', result: operation.promise });
  const handling = fallback.onModelUnavailable();
  await vi.advanceTimersByTimeAsync(0);

  disconnected.abort();
  await handling;
  operation.resolve({ status: 200, body: { status: 'BOOKED' } });
  expect(play).not.toHaveBeenCalled();
  expect(hangUp).not.toHaveBeenCalled();
});

it('keeps local model engine failures typed and never selects a SIP/provider fallback', async () => {
  const model = vi.fn(async () => { throw new Error('caller PII; raw stderr; provider secret'); });
  const failure = vi.fn(async () => {});
  const dialogue = createLocalVoiceModelDialogue(model, { onModelUnavailable: failure });
  const result = await dialogue.submit({ transcript: 'Piszczą hamulce.', known: {} });
  expect(result).toEqual({ kind: 'MODEL_UNAVAILABLE' });
  expect(JSON.stringify(result)).not.toMatch(/PII|stderr|secret/);
  expect(failure).toHaveBeenCalledOnce();
  expect(failure).toHaveBeenCalledWith();
  expect(model).toHaveBeenCalledExactlyOnceWith([{ role: 'user', content: 'Piszczą hamulce.' }], expect.any(AbortSignal));
});
