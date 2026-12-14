import { expect, it, vi } from 'vitest';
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

it('ignores a mark returned by clear while a newer prompt is playing', async () => {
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
    dialogue.media(Buffer.alloc(480, 1));
    dialogue.media(Buffer.alloc(1600, 0xff));
    dialogue.media(Buffer.alloc(1600, 0xff));
    await vi.waitFor(() => expect(play).toHaveBeenCalledTimes(2));
    expect(clear).toHaveBeenCalledOnce();

    dialogue.mark(play.mock.calls[0]![1]);
    dialogue.media(Buffer.alloc(480, 2));
    expect(clear).toHaveBeenCalledTimes(2);
    dialogue.media(Buffer.alloc(1600, 0xff));
    dialogue.media(Buffer.alloc(1600, 0xff));
    await vi.waitFor(() => expect(onContactReady).toHaveBeenCalledOnce());
  } finally { dialogue.close(); }
});
