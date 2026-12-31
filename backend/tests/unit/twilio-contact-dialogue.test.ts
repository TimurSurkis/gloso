import { expect, it, vi } from 'vitest';
import { encodeMuLaw } from '../../src/infrastructure/mu-law.js';
import { startContactDialogue } from '../../src/infrastructure/twilio-contact-dialogue.js';

it.each(['confirmation', 'abort error'] as const)('clears audio at disconnect and ignores a late %s', async (outcome) => {
  let resolve!: (text: string) => void;
  let reject!: (error: Error) => void;
  const delayed = new Promise<string>((done, fail) => { resolve = done; reject = fail; });
  const recognize = vi.fn((_audio: Buffer, _signal: AbortSignal) => delayed);
  const play = vi.fn();
  const onContactReady = vi.fn();
  const fail = vi.fn();
  const dialogue = startContactDialogue({
    call: { tenantId: 'tenant', callId: 'call', binding: 'binding' },
    streamSid: 'stream', from: '+12025550190', allowedCountries: null,
    deps: { recognize, synthesize: async () => Buffer.from([1]), onContactReady },
    play, clear: vi.fn(), end: vi.fn(), fail,
  });
  await vi.waitFor(() => expect(play).toHaveBeenCalledOnce());
  dialogue.mark(play.mock.calls[0]![1]);
  dialogue.media(Buffer.alloc(480, 0x01));
  dialogue.media(Buffer.alloc(1600, 0xff));
  dialogue.media(Buffer.alloc(1600, 0xff));
  expect(recognize).toHaveBeenCalledOnce();
  const [utterance, signal] = recognize.mock.calls[0]!;
  expect(utterance[0]).toBe(1);

  dialogue.close();
  expect(signal.aborted).toBe(true);
  expect(utterance.every((byte) => byte === 0)).toBe(true);
  if (outcome === 'confirmation') resolve('tak');
  else reject(new Error('WHISPER_FAILED'));
  await delayed.catch(() => {});
  expect(onContactReady).not.toHaveBeenCalled();
  expect(fail).not.toHaveBeenCalled();
});

it('ignores background sounds and late marks but still lets speech interrupt playback', async () => {
  const play = vi.fn((_audio: Buffer, _mark: string) => {});
  const clear = vi.fn();
  const onContactReady = vi.fn();
  const recognize = vi.fn(async (utterance: Buffer) => utterance[0] === 1 ? 'Może.' : 'Tak.');
  const dialogue = startContactDialogue({
    call: { tenantId: 'tenant', callId: 'call', binding: 'binding' },
    streamSid: 'stream', from: '+12025550190', allowedCountries: null,
    deps: { recognize, synthesize: async () => Buffer.from([1]), onContactReady },
    play, clear, end: vi.fn(), fail: () => { throw new Error('DIALOGUE_FAILED'); },
  });
  try {
    await vi.waitFor(() => expect(play).toHaveBeenCalledOnce());
    for (let frame = 0; frame < 50; frame++) dialogue.media(Buffer.alloc(160, encodeMuLaw(400)));
    dialogue.media(Buffer.alloc(800, 2)); // A loud 100 ms knock should not interrupt.
    dialogue.media(Buffer.alloc(160, 0xff));
    expect(clear).not.toHaveBeenCalled();
    expect(recognize).not.toHaveBeenCalled();

    dialogue.media(Buffer.alloc(1120, 1));
    dialogue.media(Buffer.alloc(1600, 0xff));
    dialogue.media(Buffer.alloc(1600, 0xff));
    await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(2));
    expect(clear).toHaveBeenCalledOnce();

    dialogue.mark(play.mock.calls[0]![1]);
    dialogue.media(Buffer.alloc(1120, 2));
    expect(clear).toHaveBeenCalledTimes(2);
    dialogue.media(Buffer.alloc(1600, 0xff));
    dialogue.media(Buffer.alloc(1600, 0xff));
    await vi.waitFor(() => expect(onContactReady).toHaveBeenCalledOnce());
  } finally { dialogue.close(); }
});

it('still recognizes a quiet answer after playback', async () => {
  const play = vi.fn((_audio: Buffer, _mark: string) => {});
  const recognize = vi.fn(async () => 'Tak.');
  const onContactReady = vi.fn();
  const dialogue = startContactDialogue({
    call: { tenantId: 'tenant', callId: 'call', binding: 'binding' },
    streamSid: 'stream', from: '+12025550190', allowedCountries: null,
    deps: { recognize, synthesize: async () => Buffer.from([1]), onContactReady },
    play, clear: vi.fn(), end: vi.fn(), fail: () => { throw new Error('DIALOGUE_FAILED'); },
  });
  try {
    await vi.waitFor(() => expect(play).toHaveBeenCalledOnce());
    dialogue.mark(play.mock.calls[0]![1]);
    dialogue.media(Buffer.alloc(1280, encodeMuLaw(400)));
    dialogue.media(Buffer.alloc(1600, 0xff));
    dialogue.media(Buffer.alloc(1600, 0xff));
    await vi.waitFor(() => expect(onContactReady).toHaveBeenCalledOnce());
    expect(recognize).toHaveBeenCalledOnce();
  } finally { dialogue.close(); }
});

it.each(['silence', 'speech', 'disconnect'] as const)('handles %s while waiting for the caller’s name', async (outcome) => {
  vi.useFakeTimers();
  const abortController = new AbortController();
  const play = vi.fn((_audio: Buffer, _mark: string) => {});
  const recognize = vi.fn().mockResolvedValueOnce('Tak.')
    .mockResolvedValueOnce('Proszę przekazać zgłoszenie.').mockResolvedValueOnce('Łucja.').mockResolvedValueOnce('Tak.');
  const relay = vi.fn(async () => ({
    status: 200, body: { status: 'RELAY_ACCEPTED_BY_PROVIDER', visit_confirmed: false },
  }));
  const book = vi.fn();
  const request = vi.fn()
    .mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'RELAY_REQUEST', intent: 'NEW_REQUEST',
      preferredTime: { kind: 'ANY' }, clientName: null, vehicle: { make: 'Skoda', model: 'Fabia' },
      problemDescription: 'Silnik nie działa.' }))
    .mockResolvedValueOnce('{"version":1,"kind":"CLARIFY_D078","missingFields":["clientName"],"reply":"Jak masz na imię?"}');
  const synthesizeReply = vi.fn(async (_text: string) => Buffer.from([1]));
  const dialogue = startContactDialogue({
    call: { tenantId: 'tenant', callId: 'call', binding: 'binding' },
    streamSid: 'stream', from: '+12025550190', allowedCountries: null, abortController,
    trustedContext: {
      accountSid: 'account', callSid: 'binding', streamSid: 'stream', tenantId: 'tenant', callId: 'call',
      signal: abortController.signal, claimExternalAction: () => true,
    },
    deps: { recognize, synthesize: async () => Buffer.from([1]), onContactReady: async () => {},
      synthesizeReply, structuredModel: { request }, actionUseCases: { availability: vi.fn(), book, relay } },
    play, clear: vi.fn(), end: vi.fn(), fail: () => { throw new Error('DIALOGUE_FAILED'); },
  });
  const speak = () => {
    dialogue.media(Buffer.alloc(480, 1));
    dialogue.media(Buffer.alloc(4800, 0xff));
  };
  const acknowledge = () => dialogue.mark(play.mock.lastCall![1]);
  try {
    await vi.advanceTimersByTimeAsync(0);
    acknowledge();
    speak();
    await vi.advanceTimersByTimeAsync(0);
    speak();
    await vi.advanceTimersByTimeAsync(5000);
    expect(synthesizeReply).toHaveBeenCalledExactlyOnceWith('Jak masz na imię?', dialogue.signal);

    acknowledge();
    await vi.advanceTimersByTimeAsync(4999);
    expect(synthesizeReply).toHaveBeenCalledOnce();
    if (outcome === 'disconnect') {
      dialogue.close();
      await vi.advanceTimersByTimeAsync(1);
      expect(synthesizeReply).toHaveBeenCalledOnce();
      expect(relay).not.toHaveBeenCalled();
      expect(book).not.toHaveBeenCalled();
      return;
    }

    if (outcome === 'silence') {
      await vi.advanceTimersByTimeAsync(1);
      expect(synthesizeReply).toHaveBeenCalledTimes(2);
      expect(synthesizeReply).toHaveBeenLastCalledWith('Jak masz na imię?', dialogue.signal);
      expect(recognize).toHaveBeenCalledTimes(2);
      acknowledge();
      await vi.advanceTimersByTimeAsync(5000);
      expect(synthesizeReply).toHaveBeenCalledTimes(2);
    }
    speak();
    await vi.advanceTimersByTimeAsync(1);
    expect(synthesizeReply).toHaveBeenCalledTimes(outcome === 'silence' ? 3 : 2);
    expect(synthesizeReply.mock.lastCall?.[0]).toContain('Łucja. Czy potwierdzasz');
    expect(relay).not.toHaveBeenCalled();
    expect(book).not.toHaveBeenCalled();
    acknowledge();
    speak();
    await vi.advanceTimersByTimeAsync(0);
    expect(relay).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ client_name: 'Łucja' }));
  } finally {
    if (!dialogue.signal.aborted) dialogue.close();
    vi.useRealTimers();
  }
});
