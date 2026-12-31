import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { makeLocalContactSpeech, makePiper, transcribe } from '../../scripts/local-voice-engines.js';
import { generateLocalIntent } from '../../src/infrastructure/local-voice-engines.js';
import { twilioMediaEndedPath, twilioMediaStatusPath } from '../../src/http/twilio-media-streams.js';
import type { MediaStreamsDependencies } from '../../src/http/twilio-media-streams.js';
import type { ContactDialogueDependencies } from '../../src/infrastructure/twilio-contact-dialogue.js';
import type { CallLocalAvailabilityRequest, CallLocalBookingPayload,
  CallLocalRelayPayload } from '../../src/infrastructure/call-local-voice-action-port.js';
import { accountSid, callSid, origin, otherStream, streamSid, withCall } from '../helpers/signed-media-stream.js';

it('clears audio and discards late recognition when the caller stops the signed Media Stream', async () => {
  let complete!: (text: string) => void;
  const recognition = new Promise<string>((resolve) => { complete = resolve; });
  const recognize = vi.fn((_audio: Buffer, _signal: AbortSignal) => recognition);
  const onContactReady = vi.fn();

  await withCall({ recognize, onContactReady }, async ({ socket, peer }) => {
    peer.sayYes();
    await vi.waitFor(() => expect(recognize).toHaveBeenCalledOnce());
    const [audio, signal] = recognize.mock.calls[0]!;
    expect(audio[0]).toBe(1);
    const closed = once(socket, 'close');
    peer.stop();
    expect((await closed)[0]).toBe(1000);
    expect(signal.aborted).toBe(true);
    expect(audio.every((byte) => byte === 0)).toBe(true);
    complete('Tak.');
    await recognition;
    expect(onContactReady).not.toHaveBeenCalled();
    expect(peer.clips).toEqual([1]);
  });
});

it('fails closed on a repeated start or any authenticated stream identity mismatch', async () => {
  await withCall({}, async ({ socket, peer, grant }) => {
    peer.start(grant);
    await vi.waitFor(() => expect(peer.marks).toHaveLength(1));
    const closed = once(socket, 'close');
    peer.start(grant, otherStream, accountSid, callSid, false);
    expect((await closed)[0]).toBe(1008);
  });

  await withCall({}, async ({ socket, peer }) => {
    peer.sayYes();
    await vi.waitFor(() => expect(peer.marks).toHaveLength(1));
    const closed = once(socket, 'close');
    peer.acknowledge(peer.marks[0]!, otherStream);
    expect((await closed)[0]).toBe(1008);
  });

  for (const [account, call] of [[`AC${'9'.repeat(32)}`, callSid], [accountSid, `CA${'9'.repeat(32)}`]]) {
    await withCall({}, async ({ socket, peer, grant }) => {
      const closed = once(socket, 'close');
      peer.start(grant, streamSid, account, call);
      expect((await closed)[0]).toBe(1008);
    }, false);
  }

  await withCall({}, async ({ socket, callback }) => {
    const closed = once(socket, 'close');
    expect(await callback('stream-stopped', new Date().toISOString(), { StreamSid: otherStream })).toBe(409);
    expect((await closed)[0]).toBe(1008);
  });

  await withCall({}, async ({ socket, peer, grant, callback, timing }) => {
    expect(await callback('stream-started', new Date().toISOString(), { StreamSid: otherStream })).toBe(204);
    const closed = once(socket, 'close');
    peer.start(grant);
    expect((await closed)[0]).toBe(1008);
    expect(timing()).toMatchObject({ state: 'UNBOUND' });
  }, false);
});

it('fails closed on duplicate or out-of-order WebSocket sequence numbers', async () => {
  await withCall({}, async ({ socket, timing }) => {
    const closed = once(socket, 'close');
    // The start frame was sequence 1; replaying that sequence is a protocol violation.
    socket.send(JSON.stringify({ event: 'mark', streamSid,
      sequenceNumber: '1', mark: { name: 'stale' } }));
    expect((await closed)[0]).toBe(1008);
    expect(timing()?.socketClose).toEqual({ localCode: 1008, peerCode: null, rejectedCheck: 'SEQUENCE' });
  });
});

it('ends the dialogue at its admission deadline and keeps only timing available for late callbacks', async () => {
  const onReady = vi.fn<NonNullable<MediaStreamsDependencies['onReady']>>();
  await withCall({ onReady }, async ({ socket, peer, grant, timing }) => {
    const closed = once(socket, 'close');
    peer.start(grant);
    expect((await closed)[0]).toBe(1000);
    expect(timing()).toMatchObject({ state: 'INCOMPLETE', detachReason: 'DEADLINE' });
    expect(onReady.mock.calls[0]![0].signal.aborted).toBe(true);
  }, false, 100);
});

it('creates an immutable call-local trusted context with a one-shot action budget', async () => {
  const onReady = vi.fn<NonNullable<MediaStreamsDependencies['onReady']>>();
  const onUnconfirmedEnd = vi.fn<NonNullable<MediaStreamsDependencies['onUnconfirmedEnd']>>();
  const onStreamStopped = vi.fn<NonNullable<MediaStreamsDependencies['onStreamStopped']>>();
  await withCall({ onReady, onUnconfirmedEnd, onStreamStopped }, async ({ socket, peer }) => {
    peer.sayYes();
    await vi.waitFor(() => expect(onReady).toHaveBeenCalledOnce());
    const [context] = onReady.mock.calls[0]!;
    expect(Object.isFrozen(context)).toBe(true);
    expect(context).toMatchObject({ accountSid, callSid, streamSid, tenantId: 'tenant', callId: 'call' });
    expect(context.claimExternalAction()).toBe(true);
    expect(context.claimExternalAction()).toBe(false);
    expect(context.signal.aborted).toBe(false);
    const closed = once(socket, 'close');
    peer.stop();
    await closed;
    expect(context.signal.aborted).toBe(true);
    await vi.waitFor(() => expect(onUnconfirmedEnd).toHaveBeenCalledExactlyOnceWith(context));
    expect(onStreamStopped).not.toHaveBeenCalled();
  });
});

it('binds the post-contact action port to the authenticated call and selected contact', async () => {
  const availability = vi.fn(async () => ({ status: 200, body: { status: 'SLOTS_AVAILABLE',
    slots: [{ slot_id: 'signed-slot', start_at: '2026-06-01T10:00:00Z', end_at: '2026-06-01T11:00:00Z' }] } }));
  const book = vi.fn(async () => ({ status: 200, body: { status: 'BOOKED' } }));
  const relay = vi.fn(async () => ({ status: 200,
    body: { status: 'RELAY_ACCEPTED_BY_PROVIDER', visit_confirmed: false } }));
  const results: unknown[] = [];
  await withCall({ actionUseCases: { availability: availability as never, book: book as never, relay: relay as never },
    async onContactReady(_call, _submit, _signal, actions) {
      if (!actions) throw new Error('ACTION_PORT_UNAVAILABLE');
      results.push(await actions.book({ client_name: 'Jan Testowy', vehicle: { make: 'Skoda', model: 'Fabia' },
        problem_description: 'Świeci się kontrolka oleju.', slot_id: 'signed-slot',
        tenant_id: 'forged-tenant', call_id: 'forged-call', contact_phone: '+19995550123' } as never));
      const offered = await actions.availability({ service_id: null, range_start: '2026-06-01T00:00:00Z',
        range_end: '2026-06-02T00:00:00Z' });
      if (offered.status !== 'SLOTS_AVAILABLE') throw new Error('AVAILABILITY_UNAVAILABLE');
      const request: CallLocalBookingPayload = { client_name: 'Jan Testowy', vehicle: { make: 'Skoda', model: 'Fabia' },
        problem_description: 'Świeci się kontrolka oleju.', slotRef: offered.slots[0]!.slotRef };
      results.push(await actions.book(request));
      const relayRequest: CallLocalRelayPayload = { client_name: 'Jan Testowy', vehicle: { make: 'Skoda', model: 'Fabia' },
        problem_description: 'Świeci się kontrolka oleju.', preferred_time: { kind: 'ANY' },
        intent: 'NEW_REQUEST' };
      results.push(await actions.relay(relayRequest));
    },
  }, async ({ peer }) => {
    peer.sayYes();
    await vi.waitFor(() => expect(results).toHaveLength(3));
    expect(results).toEqual([
      { status: 'INVALID_PAYLOAD' },
      { status: 'COMPLETED', action: 'BOOKING', result: 'BOOKED' },
      { status: 'ATTEMPT_ALREADY_USED' },
    ]);
    expect(book).toHaveBeenCalledExactlyOnceWith({ tenantId: 'tenant', callId: 'call', binding: callSid },
      { client_name: 'Jan Testowy', vehicle: { make: 'Skoda', model: 'Fabia' },
        problem_description: 'Świeci się kontrolka oleju.', slot_id: 'signed-slot', contact_phone: '+12025550190' });
    expect(relay).not.toHaveBeenCalled();
  });
});

it.each([
  { from: 'anonymous', action: 'BOOKING' },
  { from: '+12025550190', action: 'RELAY' },
] as const)('uses only the keypad contact for $action when From is $from', async ({ from, action }) => {
  const synthesize = vi.fn<ContactDialogueDependencies['synthesize']>(async () => Buffer.from([1]));
  const recognize = vi.fn(async () => 'Nie.');
  const availability = vi.fn(async () => ({ status: 200, body: { status: 'SLOTS_AVAILABLE',
    slots: [{ slot_id: 'signed-slot', start_at: '2030-01-01T10:00:00Z', end_at: '2030-01-01T11:00:00Z' }] } }));
  const book = vi.fn(async () => ({ status: 200, body: { status: 'BOOKED' } }));
  const relay = vi.fn(async () => ({ status: 200, body: { status: 'RELAY_ACCEPTED_BY_PROVIDER', visit_confirmed: false } }));
  const intake = { client_name: 'Jan Testowy', vehicle: { make: 'Skoda', model: 'Fabia' },
    problem_description: 'Świeci się kontrolka oleju.' };
  const onContactReady = vi.fn<ContactDialogueDependencies['onContactReady']>(async (_call, _submit, _signal, actions) => {
    if (action === 'BOOKING') {
      const offered = await actions!.availability({
        service_id: null, range_start: '2030-01-01T09:00:00Z', range_end: '2030-01-01T11:00:00Z',
      });
      if (offered.status !== 'SLOTS_AVAILABLE') throw new Error('EXPECTED_SLOTS');
      await actions!.book({ ...intake, slotRef: offered.slots[0]!.slotRef });
    } else {
      await actions!.relay({ ...intake, intent: 'NEW_REQUEST', preferred_time: { kind: 'ANY' } });
    }
  });
  const expectedContact = expect.objectContaining({ contact_phone: '+48501234567' });
  await withCall({ synthesize, recognize, onContactReady, actionUseCases: { availability, book, relay } },
    async ({ peer, admit, repeatInbound }) => {
      expect(admit).toHaveBeenCalledExactlyOnceWith({ callSid, to: '+12025550101', from });
      if (from === 'anonymous') {
        expect(synthesize.mock.calls[0]?.[0]).toBe('ENTER_CONTACT');
        expect(await (await repeatInbound('restricted')).text()).toBe('<Response><Hangup/></Response>');
      } else {
        expect(synthesize.mock.calls[0]?.[0]).toBe('CONFIRM_CALLER_ID');
        peer.sayYes(); // The synthetic recognizer returns "Nie".
        await vi.waitFor(() => expect(peer.marks).toHaveLength(2));
        expect(synthesize.mock.calls[1]?.[0]).toBe('ENTER_CONTACT');
      }

      peer.enterDigits('123#');
      await vi.waitFor(() => expect(synthesize.mock.lastCall?.[0]).toBe('INVALID_CONTACT'));
      expect(onContactReady).not.toHaveBeenCalled();
      expect(book).not.toHaveBeenCalled();
      expect(relay).not.toHaveBeenCalled();

      peer.enterDigits('501234567#');
      if (action === 'BOOKING') {
        await vi.waitFor(() => expect(book).toHaveBeenCalledExactlyOnceWith(
          { tenantId: 'tenant', callId: 'call', binding: callSid }, expectedContact));
        expect(relay).not.toHaveBeenCalled();
        expect(recognize).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(relay).toHaveBeenCalledExactlyOnceWith(
          { tenantId: 'tenant', callId: 'call', binding: callSid }, expectedContact));
        expect(book).not.toHaveBeenCalled();
        expect(recognize).toHaveBeenCalledOnce();
      }
    }, true, 10_000, from);
});

async function checkCallerBooking(status: string, notice: string, options: { speech?: boolean; model?: boolean } = {}) {
  const timing = { timeout: options.model ? 40_000 : options.speech ? 25_000 : 1000 };
  const piperBinary = process.env.VOICE_PIPER_BIN ?? '';
  const speech = options.speech ? await makeLocalContactSpeech({
    piperBinary, piperModel: process.env.VOICE_PIPER_REPLY_MODEL ?? '',
    whisperSmallPort: Number(process.env.VOICE_WHISPER_SMALL_PORT ?? '8179'),
  }) : undefined;
  const fixtureSpeech = options.speech
    ? await makePiper(piperBinary, process.env.VOICE_PIPER_FIXTURE_MODEL ?? '') : undefined;
  const onReady = vi.fn<NonNullable<MediaStreamsDependencies['onReady']>>();
  const onUnconfirmedEnd = vi.fn<NonNullable<MediaStreamsDependencies['onUnconfirmedEnd']>>();
  const onStreamStopped = vi.fn<NonNullable<MediaStreamsDependencies['onStreamStopped']>>();
  const availability = vi.fn<NonNullable<ContactDialogueDependencies['actionUseCases']>['availability']>(
    async () => ({ status: 200, body: { status: 'SLOTS_AVAILABLE',
    slots: [{ slot_id: 'first-slot', start_at: '2030-01-01T10:00:00.000Z', end_at: '2030-01-01T11:00:00.000Z' },
      { slot_id: 'second-slot', start_at: '2030-01-01T12:00:00.000Z', end_at: '2030-01-01T13:00:00.000Z' }],
    truncated: false, next_range_start: null } }),
  );
  const book = vi.fn(async () => ({ status: 200, body: { status } }));
  const relay = vi.fn();
  let modelCalls = 0;
  const structuredRequest = vi.fn(async (messages: readonly { role: 'user' | 'assistant'; content: string }[],
    signal: AbortSignal, canSelectSlot: boolean) => {
    if (options.model) {
      return generateLocalIntent(Number(process.env.VOICE_LOCAL_MODEL_PORT ?? '8180'), messages, signal, canSelectSlot);
    }
    modelCalls++;
    if (modelCalls === 1) return JSON.stringify({ version: 1, kind: 'CHECK_AVAILABILITY', serviceName: null,
      rangeStart: '2030-01-01T00:00:00', rangeEnd: '2030-01-02T00:00:00' });
    const offered = JSON.parse(messages.filter((message) => message.role === 'assistant').at(-1)!.content) as {
      slots: { slotRef: string }[];
    };
    expect(messages.at(-1)?.content).toMatch(/drugi termin/i);
    return JSON.stringify({ version: 1, kind: 'BOOK_SLOT', slotRef: offered.slots[1]!.slotRef,
      clientName: 'Jan Testowy', vehicle: { make: 'Skoda', model: 'Fabia' },
      problemDescription: 'Świeci się kontrolka oleju.' });
  });
  const recognize = vi.fn<ContactDialogueDependencies['recognize']>(speech?.recognize);
  if (!speech) recognize.mockResolvedValueOnce('Tak.')
    .mockResolvedValueOnce(options.model
      ? 'Proszę: wymiana oleju od 2030-01-01T09:00:00 do 2030-01-01T17:00:00.'
      : 'Sprawdź termin.')
    .mockResolvedValueOnce(options.model ? 'Drugi termin. Nazywam się Jan Testowy. Skoda Fabia. Piszczą hamulce.' : 'Drugi termin.')
    .mockResolvedValue(status === 'DECLINED' ? 'Nie.' : 'Tak.');
  const synthesizeReply = vi.fn(speech?.synthesizeReply ?? (async () => Buffer.from([9])));
  const onContactReady = vi.fn<ContactDialogueDependencies['onContactReady']>(async () => {});

  await withCall({ ...speech, onReady, onUnconfirmedEnd, onStreamStopped, recognize,
    onContactReady,
    structuredModel: { request: structuredRequest },
    synthesizeReply,
    actionUseCases: { availability, book, relay },
  }, async ({ socket, peer, callback, admit, grant }) => {
    async function say(text: string) {
      const clip = fixtureSpeech ? await fixtureSpeech(text) : Buffer.alloc(1280, 1);
      try { peer.speak(clip); }
      finally { clip.fill(0); }
    }

    if (options.speech) {
      peer.start(grant);
      await vi.waitFor(() => expect(peer.marks).toHaveLength(1), timing);
      peer.acknowledge(peer.marks[0]!);
    }
    expect(admit).toHaveBeenCalledExactlyOnceWith({ callSid, to: '+12025550101', from: '+12025550190' });
    await vi.waitFor(() => expect(onReady).toHaveBeenCalledOnce());
    const context = onReady.mock.calls[0]![0];
    const startedAt = new Date(Date.now() - 100).toISOString();
    expect(await callback('stream-started', startedAt)).toBe(204);

    await say('Tak.');
    await vi.waitFor(() => expect(onContactReady).toHaveBeenCalledOnce(), timing);
    expect(onContactReady.mock.calls[0]![3]?.attemptBudget).toBe(1);
    await say(options.model
      ? 'Sprawdź terminy dla usługi wymiana oleju pierwszego stycznia dwa tysiące trzydziestego roku od dziewiątej do siedemnastej.'
      : 'Sprawdź termin.');
    await vi.waitFor(() => expect(peer.marks).toHaveLength(2), timing);
    expect(availability).toHaveBeenCalledOnce();
    if (options.model) {
      const request = availability.mock.calls[0]![1] as CallLocalAvailabilityRequest;
      expect(availability.mock.calls[0]![2]).toMatch(/^wymiana oleju$/i);
      expect(Date.parse(request.range_start)).toBe(Date.parse('2030-01-01T09:00:00+01:00'));
      expect(Date.parse(request.range_end)).toBe(Date.parse('2030-01-01T17:00:00+01:00'));
    }
    expect(synthesizeReply.mock.calls[0]?.[0]).toMatch(/1\..*11:00.*2\..*13:00/);
    peer.acknowledge(peer.marks[1]!);
    expect(book).not.toHaveBeenCalled();
    if (!options.model) expect(structuredRequest).toHaveBeenCalledOnce();

    await say(options.model
      ? 'Drugi termin, nazywam się Anna, Skoda Fabia, silnik nie działa.'
      : 'Drugi termin.');
    if (options.speech && options.model) {
      await vi.waitFor(() => expect(recognize).toHaveBeenCalledTimes(3), timing);
      const recognized = await recognize.mock.results[2]!.value;
      expect(/drugi termin/i.test(recognized)).toBe(true);
    }
    await vi.waitFor(() => expect(peer.marks).toHaveLength(3), timing);
    expect(synthesizeReply.mock.calls[1]?.[0]).toMatch(/13:00.*potwierdzasz/);
    if (!options.model) expect(synthesizeReply.mock.calls[1]?.[0]).toContain('Jan Testowy.');
    expect(book).not.toHaveBeenCalled();
    const modelCallsBeforeConfirmation = structuredRequest.mock.calls.length;

    if (status === 'DECLINED') {
      peer.acknowledge(peer.marks[2]!);
      await say('Nie.');
      await vi.waitFor(() => expect(peer.marks).toHaveLength(4), timing);
      expect(synthesizeReply.mock.calls[2]?.[0]).toMatch(/1\..*11:00.*2\..*13:00/);
      expect(book).not.toHaveBeenCalled();
      expect(relay).not.toHaveBeenCalled();
      return;
    }

    // "Tak" while the prompt is still playing interrupts it. Its late mark
    // (also emitted by Twilio after clear) must not qualify as confirmation.
    const previousClears = peer.clears;
    await say('Tak.');
    peer.acknowledge(peer.marks[2]!);
    await vi.waitFor(() => expect(peer.marks).toHaveLength(4), timing);
    expect(peer.clears).toBe(previousClears + 1);
    expect(book).not.toHaveBeenCalled();
    peer.acknowledge(peer.marks[3]!);
    const clipsBeforeConfirmation = peer.clips.length;
    await say('Tak.');
    await vi.waitFor(() => expect(book).toHaveBeenCalledOnce(), timing);
    await vi.waitFor(() => expect(peer.marks).toHaveLength(5), timing);
    expect(peer.clips.length).toBeGreaterThan(clipsBeforeConfirmation);
    expect(synthesizeReply.mock.calls[3]?.[0]).toContain(notice);
    if (status === 'BOOKED') expect(synthesizeReply.mock.calls[3]?.[0]).toContain('13:00');
    expect(relay).not.toHaveBeenCalled();
    expect(book).toHaveBeenCalledExactlyOnceWith({ tenantId: 'tenant', callId: 'call', binding: callSid }, {
      client_name: options.speech && options.model ? expect.stringMatching(/^anna$/i) : 'Jan Testowy',
      vehicle: { make: 'Skoda', model: 'Fabia' },
      problem_description: options.speech && options.model ? expect.stringMatching(/^(silnik nie działa|nie działa silnik)\.?$/i)
        : options.model ? expect.stringMatching(/^piszczą hamulce\.?$/i) : 'Świeci się kontrolka oleju.',
      slot_id: 'second-slot', contact_phone: '+12025550190',
    });
    expect(context.claimExternalAction()).toBe(false);
    expect(JSON.stringify(structuredRequest.mock.calls)).not.toContain('+12025550190');
    const closed = once(socket, 'close');
    expect(socket.readyState).toBe(WebSocket.OPEN);
    peer.acknowledge(peer.marks[4]!);
    expect((await closed)[0]).toBe(1000);
    const stoppedAt = new Date().toISOString();
    expect(await callback('stream-stopped', stoppedAt)).toBe(204);
    expect(onStreamStopped).toHaveBeenCalledExactlyOnceWith(context, new Date(stoppedAt));
    expect(context.signal.aborted).toBe(true);
    expect(structuredRequest).toHaveBeenCalledTimes(modelCallsBeforeConfirmation);
    if (!options.model) expect(modelCallsBeforeConfirmation).toBe(2);
  }, !options.speech, options.speech || options.model ? 120_000 : 10_000);
}

it.each([
  ['BOOKED', 'Wizyta potwierdzona:'],
  ['PENDING_VERIFICATION', 'Nie można teraz potwierdzić wyniku.'],
  ['DECLINED', ''],
])('requires confirmation of the caller’s second choice and handles %s',
  (status, notice) => checkCallerBooking(status, notice));

it.runIf(process.env.GLOSO_TEST_LOCAL_CONTACT_SPEECH === '1')(
  'uses Polish speech to choose, interrupt, confirm and hear the booked slot',
  { timeout: 120_000 },
  () => checkCallerBooking('BOOKED', 'Wizyta potwierdzona:', { speech: true }),
);

it.runIf(process.env.GLOSO_TEST_LOCAL_INTENT_MODEL === '1')(
  'books the second slot using the local structured model',
  { timeout: 120_000 },
  () => checkCallerBooking('BOOKED', 'Wizyta potwierdzona:', { model: true }),
);

it.runIf(process.env.GLOSO_TEST_LOCAL_CONTACT_SPEECH === '1' && process.env.GLOSO_TEST_LOCAL_INTENT_MODEL === '1')(
  'books the second slot after a spoken Polish date using the real local engines',
  { timeout: 120_000 },
  () => checkCallerBooking('BOOKED', 'Wizyta potwierdzona:', { speech: true, model: true }),
);

it('reads back the Relay name and announces acceptance only after the caller confirms', async () => {
  const relay = vi.fn(async () => ({ status: 200, body: { status: 'RELAY_ACCEPTED_BY_PROVIDER', visit_confirmed: false } }));
  const book = vi.fn();
  const synthesizeReply = vi.fn(async (_text: string) => Buffer.from([9]));
  await withCall({ synthesizeReply,
    recognize: vi.fn().mockResolvedValueOnce('Tak.').mockResolvedValueOnce('Proszę przekazać zgłoszenie. Nazywam się Jan Testowy.')
      .mockResolvedValueOnce('Tak.'),
    structuredModel: { request: async () => JSON.stringify({ version: 1, kind: 'RELAY_REQUEST', intent: 'NEW_REQUEST',
      preferredTime: { kind: 'ANY' }, clientName: 'Jan Testowy', vehicle: { make: 'Skoda', model: 'Fabia' },
      problemDescription: 'Świeci się kontrolka oleju.' }) },
    actionUseCases: { availability: vi.fn(), book, relay },
  }, async ({ socket, peer }) => {
    peer.sayYes();
    await vi.waitFor(() => expect(peer.marks).toHaveLength(1));
    await peer.roundTrip();
    peer.speak(Buffer.alloc(480, 2));
    await vi.waitFor(() => expect(peer.marks).toHaveLength(2));
    expect(synthesizeReply.mock.calls[0]?.[0]).toContain('Jan Testowy. Czy potwierdzasz przekazanie');
    expect(relay).not.toHaveBeenCalled();
    peer.acknowledge(peer.marks[1]!);
    peer.speak(Buffer.alloc(480, 2));
    await vi.waitFor(() => expect(peer.marks).toHaveLength(3));
    expect(relay).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ client_name: 'Jan Testowy' }));
    expect(book).not.toHaveBeenCalled();
    expect(synthesizeReply.mock.calls[1]?.[0]).toContain('Zgłoszenie przekazano. Wizyta nie jest potwierdzona.');
    const closed = once(socket, 'close');
    peer.acknowledge(peer.marks[2]!);
    expect((await closed)[0]).toBe(1000);
  });
});

async function checkRelayNameCorrection(useSpeech = false, accept = true) {
  const piperBinary = process.env.VOICE_PIPER_BIN ?? '';
  const fixtureSpeech = useSpeech ? await makePiper(piperBinary, process.env.VOICE_PIPER_FIXTURE_MODEL ?? '') : undefined;
  const speech = useSpeech ? await makeLocalContactSpeech({
    piperBinary, piperModel: process.env.VOICE_PIPER_REPLY_MODEL ?? '',
    whisperSmallPort: Number(process.env.VOICE_WHISPER_SMALL_PORT ?? '8179'),
  }) : undefined;
  const timing = { timeout: useSpeech ? 30_000 : 1000 };
  const relay = vi.fn(async (_call: unknown, _body: unknown) =>
    ({ status: 200, body: { status: 'RELAY_ACCEPTED_BY_PROVIDER', visit_confirmed: false } }));
  const request = vi.fn()
    .mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'RELAY_REQUEST', intent: 'NEW_REQUEST',
      preferredTime: { kind: 'ANY' }, clientName: null, vehicle: { make: 'Skoda', model: 'Fabia' },
      problemDescription: 'Świeci się kontrolka oleju.' }))
    .mockResolvedValueOnce('{"version":1,"kind":"CLARIFY_D078","missingFields":["clientName"],"reply":"Jak się nazywasz?"}');
  const firstName = useSpeech ? 'Nazywam się Anna.' : 'Łucjażak.';
  const correction = 'Nie, nazywam się Łucja Żak.';
  const secondCorrection = useSpeech && accept ? 'Maria Kowalska' : undefined;
  const recognize = vi.fn<ContactDialogueDependencies['recognize']>(speech?.recognize);
  if (!speech) recognize.mockResolvedValueOnce('Tak.')
    .mockResolvedValueOnce('Proszę przekazać zgłoszenie.')
    .mockResolvedValueOnce(firstName)
    .mockResolvedValueOnce(correction)
    .mockResolvedValue('Tak.');
  const synthesizeReply = vi.fn(speech?.synthesizeReply ?? (async (_text: string) => Buffer.from([9])));
  const onContactReady = vi.fn(async () => {});
  await withCall({ ...speech, synthesizeReply, recognize, onContactReady, structuredModel: { request },
    actionUseCases: { book: vi.fn(), relay, availability: vi.fn() },
  }, async ({ socket, peer, grant }) => {
    async function say(text: string) {
      const clip = fixtureSpeech ? await fixtureSpeech(text) : Buffer.alloc(480, 2);
      try { peer.speak(clip); } finally { clip.fill(0); }
    }
    if (useSpeech) peer.start(grant);
    await vi.waitFor(() => expect(peer.marks).toHaveLength(1), timing);
    peer.acknowledge(peer.marks[0]!);
    await say('Tak.');
    await vi.waitFor(() => expect(onContactReady).toHaveBeenCalledOnce(), timing);
    await say('Proszę przekazać zgłoszenie.');
    await vi.waitFor(() => expect(peer.marks).toHaveLength(2), timing);
    expect(synthesizeReply.mock.lastCall?.[0]).toBe('Jak się nazywasz?');
    expect(request.mock.calls[1]?.[0].at(-2)?.content)
      .toBe('{"status":"INCOMPLETE_REQUEST","missing_fields":["clientName"]}');
    peer.acknowledge(peer.marks[1]!);
    let expectedMarks = 2;
    if (useSpeech && accept) {
      expectedMarks++;
      await vi.waitFor(() => expect(peer.marks).toHaveLength(expectedMarks), timing);
      expect(synthesizeReply.mock.lastCall?.[0]).toBe('Jak się nazywasz?');
      expect(recognize).toHaveBeenCalledTimes(2);
      peer.acknowledge(peer.marks.at(-1)!);
    }
    await say(firstName);
    expectedMarks++;
    await vi.waitFor(() => expect(peer.marks).toHaveLength(expectedMarks), timing);
    expect(synthesizeReply.mock.lastCall?.[0]).toContain('Czy potwierdzasz przekazanie');
    if (useSpeech && accept) expect(synthesizeReply.mock.lastCall?.[0]).toContain('Anna.');
    peer.acknowledge(peer.marks.at(-1)!);
    await say(correction);
    await vi.waitFor(() => expect(recognize).toHaveBeenCalledTimes(4), timing);
    const recognized = await recognize.mock.results[3]!.value;
    const readBackName = /nazywam się[,:]?\s+(.+)\./iu.exec(recognized)?.[1];
    expect(readBackName, recognized).toBeDefined();
    expectedMarks++;
    await vi.waitFor(() => expect(peer.marks).toHaveLength(expectedMarks), timing);
    expect(synthesizeReply.mock.lastCall?.[0]).toContain(`${readBackName}. Czy potwierdzasz przekazanie`);
    expect(relay).not.toHaveBeenCalled();
    peer.acknowledge(peer.marks.at(-1)!);
    if (secondCorrection !== undefined) {
      await say(`Nazywam się ${secondCorrection}.`);
      expectedMarks++;
      await vi.waitFor(() => expect(peer.marks).toHaveLength(expectedMarks), timing);
      expect(synthesizeReply.mock.lastCall?.[0]).toContain(`${secondCorrection}. Czy potwierdzasz przekazanie`);
      expect(relay).not.toHaveBeenCalled();
      peer.acknowledge(peer.marks.at(-1)!);
    }
    await say(accept ? 'Tak.' : 'Nie.');
    await vi.waitFor(() => expect(peer.marks).toHaveLength(expectedMarks + 1), timing);
    if (accept) {
      expect(relay).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
        client_name: secondCorrection ?? 'Łucja Żak', vehicle: { make: 'Skoda', model: 'Fabia' },
        problem_description: 'Świeci się kontrolka oleju.', contact_phone: '+12025550190',
      }));
    } else {
      expect(relay).not.toHaveBeenCalled();
    }
    expect(request).toHaveBeenCalledTimes(2);
    const closed = once(socket, 'close');
    peer.acknowledge(peer.marks.at(-1)!);
    expect((await closed)[0]).toBe(1000);
  }, !useSpeech, useSpeech ? 120_000 : 10_000);
}

it('keeps a Relay draft local while clarifying and correcting only the name', () => checkRelayNameCorrection());

it('repeats the name question after an empty response from the Whisper endpoint', async () => {
  const answers = ['Tak.', 'Proszę przekazać zgłoszenie.', ' \n ', 'Anna.', 'Tak.'];
  const whisper = createServer((incoming, response) => {
    incoming.resume();
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ text: answers.shift() }));
  });
  const fixture = await mkdtemp(join(tmpdir(), 'gloso-name-response-'));
  try {
    const listening = once(whisper, 'listening');
    whisper.listen(0, '127.0.0.1');
    await listening;
    const address = whisper.address();
    if (address === null || typeof address === 'string') throw new Error('TEST_WHISPER_UNAVAILABLE');
    const model = join(fixture, 'reply.onnx');
    await writeFile(`${model}.json`, '{"audio":{"sample_rate":22050},"language":{"code":"pl_PL"}}');
    const { recognize } = await makeLocalContactSpeech({
      whisperSmallPort: address.port, piperBinary: process.execPath, piperModel: model,
    });
    const request = vi.fn()
      .mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'RELAY_REQUEST', intent: 'NEW_REQUEST',
        preferredTime: { kind: 'ANY' }, clientName: null, vehicle: { make: 'Skoda', model: 'Fabia' },
        problemDescription: 'Silnik nie działa.' }))
      .mockResolvedValueOnce('{"version":1,"kind":"CLARIFY_D078","missingFields":["clientName"],"reply":"Jak masz na imię?"}');
    const synthesizeReply = vi.fn(async (_text: string) => Buffer.from([9]));
    const onContactReady = vi.fn(async () => {});
    const relay = vi.fn(async () => ({ status: 200, body: { status: 'RELAY_ACCEPTED_BY_PROVIDER' } }));
    await withCall({ recognize, synthesizeReply, onContactReady, structuredModel: { request },
      actionUseCases: { book: vi.fn(), relay, availability: vi.fn() },
    }, async ({ peer }) => {
      peer.sayYes();
      await vi.waitFor(() => expect(onContactReady).toHaveBeenCalledOnce());
      peer.sayYes();
      await vi.waitFor(() => expect(peer.marks).toHaveLength(2));
      peer.acknowledge(peer.marks[1]!);
      peer.sayYes();
      await vi.waitFor(() => expect(peer.marks).toHaveLength(3));
      expect(synthesizeReply.mock.calls.map(([text]) => text)).toEqual(['Jak masz na imię?', 'Jak masz na imię?']);
      expect(relay).not.toHaveBeenCalled();
      peer.acknowledge(peer.marks[2]!);
      peer.sayYes();
      await vi.waitFor(() => expect(peer.marks).toHaveLength(4));
      expect(synthesizeReply.mock.lastCall?.[0]).toContain('Anna. Czy potwierdzasz');
      expect(relay).not.toHaveBeenCalled();
      peer.acknowledge(peer.marks[3]!);
      peer.sayYes();
      await vi.waitFor(() => expect(relay).toHaveBeenCalledExactlyOnceWith(expect.anything(),
        expect.objectContaining({ client_name: 'Anna' })));
      expect(answers).toEqual([]);
      expect(request).toHaveBeenCalledTimes(2);
    });
  } finally {
    whisper.closeAllConnections();
    await new Promise<void>((done) => whisper.close(() => done()));
    await rm(fixture, { recursive: true, force: true });
  }
});

it.runIf(process.env.GLOSO_TEST_LOCAL_CONTACT_SPEECH === '1').each([true, false])(
  'uses Polish audio to review a corrected name before Relay confirmation (accept: %s)',
  { timeout: 120_000 },
  (accept) => checkRelayNameCorrection(true, accept),
);

it.each([true, false])('requires a separate answer after the unknown-service Relay prompt (accept: %s)', async (accept) => {
  const relay = vi.fn(async (_call: unknown, _body: unknown) =>
    ({ status: 200, body: { status: 'RELAY_ACCEPTED_BY_PROVIDER', visit_confirmed: false } }));
  const book = vi.fn();
  const synthesizeReply = vi.fn(async (_text: string) => Buffer.from([9]));
  const request = vi.fn()
    .mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'CHECK_AVAILABILITY', serviceName: 'wymianę oleju i filtrów',
      rangeStart: '2030-01-01T10:00:00', rangeEnd: '2030-01-01T12:00:00' }))
    .mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'RELAY_REQUEST', intent: 'NEW_REQUEST',
      preferredTime: { kind: 'ANY' }, clientName: 'Jan Testowy', vehicle: { make: 'Skoda', model: 'Fabia' },
      problemDescription: 'Wymiana oleju i filtrów.' }));
  const recognize = vi.fn()
    .mockResolvedValueOnce('Tak.')
    .mockResolvedValueOnce('Proszę o wymianę oleju i filtrów.')
    .mockResolvedValueOnce('Proszę przekazać zgłoszenie do warsztatu.')
    .mockResolvedValueOnce('Tak.')
    .mockResolvedValueOnce(accept ? 'Tak, proszę.' : 'Nie.')
    .mockResolvedValue('Tak.');
  await withCall({ synthesizeReply, recognize, structuredModel: { request },
    synthesizeGoodbye: async () => Buffer.from([9]),
    actionUseCases: { book, relay, availability: async () => ({ status: 200,
      body: { status: 'RELAY_REQUIRED', reason: 'UNKNOWN_SERVICE', relay_token: 'proof' } }) },
  }, async ({ socket, peer }) => {
    const say = (samples = 480) => peer.speak(Buffer.alloc(samples, 2));
    await vi.waitFor(() => expect(peer.marks).toHaveLength(1));
    peer.acknowledge(peer.marks[0]!);
    say(); // Confirm the contact.
    await vi.waitFor(() => expect(recognize).toHaveBeenCalledOnce());
    await peer.roundTrip();
    say(); // Search for an unconfigured service.
    await vi.waitFor(() => expect(peer.marks).toHaveLength(2));
    expect(synthesizeReply.mock.lastCall?.[0]).toContain('Nie znaleziono usługi w katalogu.');
    expect(relay).not.toHaveBeenCalled();
    peer.acknowledge(peer.marks[1]!);
    // The intake spans two phrases separated by 520 ms of quiet.
    peer.speak(Buffer.alloc(480, 2), 4160);
    await peer.roundTrip();
    expect(recognize).toHaveBeenCalledTimes(2);
    say();
    await vi.waitFor(() => expect(peer.marks).toHaveLength(3));
    expect(recognize.mock.calls[2]![0]).toHaveLength(480 + 4160 + 480 + 4800);
    expect(synthesizeReply.mock.lastCall?.[0]).toContain('Czy potwierdzasz przekazanie');
    expect(relay).not.toHaveBeenCalled();

    const previousClears = peer.clears;
    say(1280); // Interrupt the confirmation with a premature "yes".
    peer.acknowledge(peer.marks[2]!);
    await vi.waitFor(() => expect(peer.marks).toHaveLength(4));
    expect(peer.clears).toBe(previousClears + 1);
    expect(relay).not.toHaveBeenCalled();

    peer.acknowledge(peer.marks[3]!);
    say();
    await vi.waitFor(() => expect(peer.marks).toHaveLength(5));
    say(); // Extra speech while the goodbye plays must not send another SMS.
    await peer.roundTrip();
    expect(relay).toHaveBeenCalledTimes(accept ? 1 : 0);
    expect(book).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(2);
    if (accept) {
      expect(relay.mock.calls[0]?.[1]).toMatchObject({ relay_token: 'proof', contact_phone: '+12025550190' });
      expect(synthesizeReply.mock.lastCall?.[0]).toContain('Zgłoszenie przekazano. Wizyta nie jest potwierdzona.');
    }
    const closed = once(socket, 'close');
    peer.acknowledge(peer.marks[4]!);
    expect((await closed)[0]).toBe(1000);
  });
});

it('settles only after signed started and stopped evidence for the bound StreamSid', async () => {
  const onReady = vi.fn<NonNullable<MediaStreamsDependencies['onReady']>>();
  const onUnconfirmedEnd = vi.fn<NonNullable<MediaStreamsDependencies['onUnconfirmedEnd']>>();
  const onStreamStopped = vi.fn<NonNullable<MediaStreamsDependencies['onStreamStopped']>>();
  await withCall({ onReady, onUnconfirmedEnd, onStreamStopped }, async ({ socket, callback }) => {
    await vi.waitFor(() => expect(onReady).toHaveBeenCalledOnce());
    const startedAt = new Date(Date.now() - 100);
    const stoppedAt = new Date();
    expect(await callback('stream-stopped', stoppedAt.toISOString())).toBe(204);
    expect(onStreamStopped).not.toHaveBeenCalled();
    expect(await callback('stream-started', startedAt.toISOString())).toBe(204);
    expect(onStreamStopped).toHaveBeenCalledExactlyOnceWith(onReady.mock.calls[0]![0], stoppedAt);
    expect(onUnconfirmedEnd).not.toHaveBeenCalled();
    expect(onReady.mock.calls[0]![0].signal.aborted).toBe(true);
    expect((await once(socket, 'close'))[0]).toBe(1000);
  });
});

it('serializes concurrent signed stop callbacks and permits retry after settlement storage failure', async () => {
  let finishSettlement!: () => void;
  const settlement = new Promise<void>((resolve) => { finishSettlement = resolve; });
  const onReady = vi.fn<NonNullable<MediaStreamsDependencies['onReady']>>();
  const onUnconfirmedEnd = vi.fn<NonNullable<MediaStreamsDependencies['onUnconfirmedEnd']>>();
  const onStreamStopped = vi.fn<NonNullable<MediaStreamsDependencies['onStreamStopped']>>()
    .mockRejectedValueOnce(new Error('private database detail'))
    .mockImplementationOnce(() => settlement);
  await withCall({ onReady, onUnconfirmedEnd, onStreamStopped }, async ({ socket, callback }) => {
    await vi.waitFor(() => expect(onReady).toHaveBeenCalledOnce());
    const startedAt = new Date(Date.now() - 100).toISOString();
    const stoppedAt = new Date().toISOString();
    expect(await callback('stream-started', startedAt)).toBe(204);
    expect(await callback('stream-stopped', stoppedAt)).toBe(503);
    const close = once(socket, 'close');
    const first = callback('stream-stopped', stoppedAt);
    await vi.waitFor(() => expect(onStreamStopped).toHaveBeenCalledTimes(2));
    const duplicate = callback('stream-stopped', stoppedAt);
    await Promise.resolve();
    expect(onStreamStopped).toHaveBeenCalledTimes(2);
    finishSettlement();
    await Promise.all([first, duplicate]);
    expect(onStreamStopped).toHaveBeenCalledTimes(2);
    expect(onUnconfirmedEnd).not.toHaveBeenCalled();
    expect((await close)[0]).toBe(1000);
  });
});

it('does not settle from a WebSocket stop frame without signed provider evidence', async () => {
  const onReady = vi.fn<NonNullable<MediaStreamsDependencies['onReady']>>();
  const onUnconfirmedEnd = vi.fn<NonNullable<MediaStreamsDependencies['onUnconfirmedEnd']>>();
  const onStreamStopped = vi.fn<NonNullable<MediaStreamsDependencies['onStreamStopped']>>();
  await withCall({ onReady, onUnconfirmedEnd, onStreamStopped }, async ({ socket, peer }) => {
    await vi.waitFor(() => expect(onReady).toHaveBeenCalledOnce());
    const closed = once(socket, 'close');
    peer.stop();
    expect((await closed)[0]).toBe(1000);
    await vi.waitFor(() => expect(onUnconfirmedEnd).toHaveBeenCalledOnce());
    expect(onStreamStopped).not.toHaveBeenCalled();
  });
});

it('settles once from signed callbacks arriving after socket loss', async () => {
  const onReady = vi.fn<NonNullable<MediaStreamsDependencies['onReady']>>();
  const onUnconfirmedEnd = vi.fn<NonNullable<MediaStreamsDependencies['onUnconfirmedEnd']>>();
  const onStreamStopped = vi.fn<NonNullable<MediaStreamsDependencies['onStreamStopped']>>();
  await withCall({ onReady, onUnconfirmedEnd, onStreamStopped }, async ({ socket, callback, timing }) => {
    await vi.waitFor(() => expect(onReady).toHaveBeenCalledOnce());
    const context = onReady.mock.calls[0]![0];
    const closed = once(socket, 'close');
    socket.terminate();
    expect((await closed)[0]).toBe(1006);
    await vi.waitFor(() => expect(onUnconfirmedEnd).toHaveBeenCalledOnce());
    expect(context.signal.aborted).toBe(true);
    expect(context.claimExternalAction()).toBe(false);
    expect(timing()).toMatchObject({ state: 'INCOMPLETE', detachReason: 'SOCKET_LOST' });
    const at = new Date().toISOString();
    expect(await callback('stream-stopped', at, {}, false)).toBe(403);
    expect(await callback('stream-stopped', at)).toBe(204);
    expect(onStreamStopped).not.toHaveBeenCalled();
    expect(await callback('stream-started', at)).toBe(204);
    expect(onStreamStopped).toHaveBeenCalledExactlyOnceWith(context, new Date(at));
    expect(await callback('stream-stopped', at)).toBe(403);
    expect(timing()).toBeNull();
  });
});

const localTurns = ['Tak.', 'Nazywam się Jan Kowalski.', 'Adres odbioru to ulica Kwiatowa.', 'Świeci się kontrolka oleju.'];

async function checkPostContactMasking(withSpeech: boolean) {
  const speak = withSpeech ? await makePiper(process.env.VOICE_PIPER_BIN ?? '', process.env.VOICE_PIPER_FIXTURE_MODEL ?? '') : null;
  const timing = { timeout: withSpeech ? 35_000 : 1000 };
  const request = vi.fn(async () => 'Synthetic reply');
  const onContactReady = vi.fn(async () => {});
  const onTurnResult = vi.fn();
  const recognize = vi.fn((audio: Buffer, signal: AbortSignal) => withSpeech
    ? transcribe(Number(process.env.VOICE_WHISPER_SMALL_PORT ?? '8179'), audio, undefined, signal)
    : Promise.resolve(localTurns[audio[0]! - 1] ?? ''));
  const deps: Partial<ContactDialogueDependencies> = { recognize, onContactReady,
    localModel: { request, knownValues: () => ({ name: ['Jan Kowalski'] }), onTurnResult } };
  await withCall(deps, async ({ peer }) => {
    async function say(index: number) {
      const audio = speak ? await speak(localTurns[index]!) : Buffer.alloc(480, index + 1);
      try { peer.speak(audio); }
      finally { audio.fill(0); }
    }

    await say(1);
    await vi.waitFor(() => expect(peer.marks).toHaveLength(2), timing);
    peer.acknowledge(peer.marks[1]!);
    expect(request).not.toHaveBeenCalled();
    expect(onContactReady).not.toHaveBeenCalled();

    await say(0);
    await vi.waitFor(() => expect(onContactReady).toHaveBeenCalledOnce(), timing);
    await say(1);
    await vi.waitFor(() => expect(onTurnResult).toHaveBeenCalledTimes(1), timing);
    const masked = { role: 'user', content: '[IMIE]' };
    const nameResult = onTurnResult.mock.calls[0]?.[1];
    let history: typeof masked[];
    if (!withSpeech || nameResult === 'MODEL_REPLY') {
      expect(request).toHaveBeenCalledExactlyOnceWith([masked], expect.any(AbortSignal));
      history = [masked];
    } else {
      expect(['REPEAT_NAME', 'REPEAT_DESCRIPTION']).toContain(nameResult);
      expect(request).not.toHaveBeenCalled();
      history = [];
    }

    await say(2);
    await vi.waitFor(() => expect(onTurnResult).toHaveBeenCalledTimes(2), timing);
    expect(onTurnResult.mock.calls[1]?.[1]).toBe('REPEAT_DESCRIPTION');
    expect(request).toHaveBeenCalledTimes(history.length);

    if (!withSpeech) {
      peer.speak(Buffer.alloc(10 * 8000 + 480, 4));
      await vi.waitFor(() => expect(onTurnResult).toHaveBeenCalledTimes(3));
      expect(onTurnResult.mock.calls[2]?.[1]).toBe('REPEAT_DESCRIPTION');
      expect(recognize).toHaveBeenCalledTimes(4);
    }

    await say(3);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(history.length + 1), timing);
    expect(request).toHaveBeenLastCalledWith([...history, { role: 'user', content: 'Świeci się kontrolka oleju.' }],
      expect.any(AbortSignal));
  }, true, withSpeech ? 120_000 : 10_000);
}

it('opens a masked local dialogue only after contact selection', () => checkPostContactMasking(false));
it.runIf(process.env.GLOSO_TEST_LOCAL_CONTACT_SPEECH === '1')(
  'masks Whisper transcription or withholds it when uncertain on a signed Media Stream', { timeout: 120_000 },
  () => checkPostContactMasking(true),
);

it('aborts the masked model request and ignores its late reply when the Media Stream closes', async () => {
  let reply!: (text: string) => void;
  const pending = new Promise<string>((resolve) => { reply = resolve; });
  const request = vi.fn((_messages: unknown, _signal: AbortSignal) => pending);
  const onContactReady = vi.fn(async () => {});
  const onTurnResult = vi.fn();
  await withCall({ onContactReady,
    recognize: async (audio) => audio[0] === 1 ? 'Tak.' : 'Piszczą hamulce.',
    localModel: { request, knownValues: () => ({}), onTurnResult },
  }, async ({ socket, peer }) => {
    peer.sayYes();
    await vi.waitFor(() => expect(onContactReady).toHaveBeenCalledOnce());
    peer.speak(Buffer.alloc(480, 2));
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    const [, signal] = request.mock.calls[0]!;
    const closed = once(socket, 'close');
    peer.stop();
    await closed;
    expect(signal.aborted).toBe(true);
    reply('Late model response');
    await pending;
    expect(onTurnResult).not.toHaveBeenCalled();
  });
});

it('closes the Media Stream at the goodbye mark without waiting for the caller to stop', async () => {
  const goodbye = Buffer.from([2, 3]);
  const onContactReady = vi.fn(async () => ({ goodbye }));
  const onStreamStopped = vi.fn<NonNullable<MediaStreamsDependencies['onStreamStopped']>>();
  await withCall({ onContactReady, onStreamStopped }, async ({ socket, peer, xml, timing, callback, afterStream }) => {
    expect(xml).toContain(`</Stream></Connect><Redirect method="POST">${origin}${twilioMediaEndedPath}</Redirect>`);
    peer.sayYes();
    await vi.waitFor(() => expect(peer.marks).toHaveLength(2));
    const introMark = peer.marks[0]!;
    const goodbyeMark = peer.marks[1]!;
    expect(goodbyeMark).not.toBe(introMark);
    expect(peer.clips).toEqual([1, 2]);
    expect(goodbye.equals(Buffer.alloc(2))).toBe(true);

    peer.acknowledge(introMark);
    await peer.roundTrip();
    expect(socket.readyState).toBe(WebSocket.OPEN);
    expect(timing()?.localDetachedAt).toBeNull();
    expect(await callback('stream-started', new Date().toISOString())).toBe(204);

    const closed = once(socket, 'close');
    peer.acknowledge(goodbyeMark);
    expect((await closed)[0]).toBe(1000);
    expect(timing()).toMatchObject({ state: 'INCOMPLETE', detachReason: 'LOCAL_HANGUP' });
    expect(onStreamStopped).not.toHaveBeenCalled();
    expect(await (await afterStream()).text()).toBe('<Response><Hangup/></Response>');
    expect(onStreamStopped).not.toHaveBeenCalled();
    expect(await callback('stream-stopped', new Date().toISOString())).toBe(204);
    expect(onStreamStopped).toHaveBeenCalledOnce();
    expect(timing()).toBeNull();
    expect(await (await afterStream()).text()).toBe('<Response><Hangup/></Response>');
    expect(onContactReady).toHaveBeenCalledOnce();
  });
});

it('returns a signed, non-AI telephone message after unexpected stream loss without settling usage', async () => {
  const onStreamStopped = vi.fn<NonNullable<MediaStreamsDependencies['onStreamStopped']>>();
  const onUnconfirmedEnd = vi.fn();
  await withCall({ onStreamStopped, onUnconfirmedEnd }, async ({ socket, afterStream, admit, timing }) => {
    const closed = once(socket, 'close');
    socket.terminate();
    await closed;
    await vi.waitFor(() => expect(onUnconfirmedEnd).toHaveBeenCalledOnce());
    expect(timing()?.detachReason).toBe('SOCKET_LOST');

    expect((await afterStream({}, false)).status).toBe(403);
    expect((await afterStream({ AccountSid: `AC${'9'.repeat(32)}` })).status).toBe(403);
    for (const fields of [{}, { CallSid: `CA${'9'.repeat(32)}` }]) {
      const response = await afterStream(fields);
      expect(response.status).toBe(200);
      expect(await response.text()).toMatch(/^<Response><Say [^>]+>[^<]+<\/Say><Hangup\/><\/Response>$/u);
    }
    expect(admit).toHaveBeenCalledOnce();
    expect(onStreamStopped).not.toHaveBeenCalled();
  });
});

it.each([
  { outcome: 'ready', from: '+12025550190' },
  { outcome: 'failed', from: 'restricted' },
  { outcome: 'disconnected', from: 'restricted' },
])('keeps the dialogue quiet while recording that the call connected: $outcome', async ({ outcome, from }) => {
  let recordConnection!: () => void;
  let failRecording!: (error: Error) => void;
  const readiness = new Promise<void>((resolve, reject) => {
    recordConnection = resolve;
    failRecording = reject;
  });
  const onReady = vi.fn<NonNullable<MediaStreamsDependencies['onReady']>>(() => readiness);
  const synthesize = vi.fn(async () => Buffer.from([1]));
  const recognize = vi.fn(async () => 'Tak.');
  const onContactReady = vi.fn(async () => {});
  await withCall({ onReady, synthesize, recognize, onContactReady }, async ({ socket, peer, grant, timing, afterStream, callback }) => {
    peer.start(grant);
    await vi.waitFor(() => expect(onReady).toHaveBeenCalledOnce());
    expect(await callback('stream-started', new Date().toISOString())).toBe(204);
    peer.sayYes();
    peer.enterDigits('500123456#');
    await peer.roundTrip();
    expect(timing()).toMatchObject({
      state: 'INCOMPLETE', localReadyAt: null, twilioStartReceivedBeforeReady: true,
    });
    expect(peer.marks).toHaveLength(0);
    expect(synthesize).not.toHaveBeenCalled();
    expect(recognize).not.toHaveBeenCalled();
    expect(onContactReady).not.toHaveBeenCalled();

    if (outcome === 'ready') {
      recordConnection();
      await vi.waitFor(() => expect(peer.marks).toHaveLength(1));
      expect(timing()?.localReadyAt).not.toBeNull();
      peer.acknowledge(peer.marks[0]!);
      peer.sayYes();
      await vi.waitFor(() => expect(onContactReady).toHaveBeenCalledOnce());
      expect(recognize).toHaveBeenCalledOnce();
      return;
    }

    const closed = once(socket, 'close');
    const [context] = onReady.mock.calls[0]!;
    if (outcome === 'failed') {
      failRecording(new Error('TEST_READY_FAILED'));
      expect((await closed)[0]).toBe(1011);
    } else {
      peer.stop();
      expect((await closed)[0]).toBe(1000);
      expect(context.signal.aborted).toBe(true);
      expect(timing()).toMatchObject({ localReadyAt: null, detachReason: 'CALLER_STOP' });
      recordConnection();
    }
    expect(await (await afterStream()).text()).toContain('<Say ');
    expect(context.signal.aborted).toBe(true);
    expect(synthesize).not.toHaveBeenCalled();
    expect(recognize).not.toHaveBeenCalled();
    expect(onContactReady).not.toHaveBeenCalled();
  }, false, 10_000, from);
});

it('revokes an unused stream grant when Twilio proceeds to the end route', async () => {
  await withCall({}, async ({ socket, peer, grant, afterStream, repeatInbound, timing }) => {
    const response = await afterStream();
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<Say ');
    expect(await (await repeatInbound('+12025550190')).text()).toBe('<Response><Hangup/></Response>');
    const closed = once(socket, 'close');
    peer.start(grant);
    expect((await closed)[0]).toBe(1008);
    expect(timing()?.state).toBe('UNBOUND');
  }, false);
});

it('binds signed callbacks to WebSocket readiness before greeting and separates the two clocks', async () => {
  let release!: (clip: Buffer) => void;
  const greeting = new Promise<Buffer>((resolve) => { release = resolve; });
  const synthesize = vi.fn(() => greeting);
  const onStreamStopped = vi.fn<NonNullable<MediaStreamsDependencies['onStreamStopped']>>();
  try {
    await withCall({ synthesize, onStreamStopped }, async ({ socket, peer, xml, grant, timing, callback }) => {
      expect(xml).toContain(`statusCallback="${origin}${twilioMediaStatusPath}" statusCallbackMethod="POST"`);
      const start = new Date(Date.now() - 1500);
      expect(await callback('stream-started', start.toISOString(), {}, false)).toBe(403);
      expect(await callback('stream-started', start.toISOString(), { AccountSid: `AC${'9'.repeat(32)}` })).toBe(403);
      expect(await callback('stream-started', start.toISOString(), { StreamName: 'another-stream' })).toBe(403);
      expect(await callback('stream-started', 'invalid')).toBe(400);
      expect(await callback('stream-started', start.toISOString())).toBe(204);
      expect(timing()).toMatchObject({ state: 'UNBOUND', localReadyAt: null, twilioStartedAt: null });

      peer.start(grant);
      await peer.roundTrip();
      expect(synthesize).toHaveBeenCalledOnce();
      expect(peer.clips).toEqual([]);
      expect(timing()).toMatchObject({
        state: 'INCOMPLETE', localDetachedAt: null, twilioStartedAt: start.getTime(), twilioStoppedAt: null,
      });
      expect(timing()!.localReadyAt).toBeGreaterThan(start.getTime());
      const stopped = once(socket, 'close');
      const stop = new Date(Date.now() + 200);
      expect(await callback('stream-stopped', stop.toISOString())).toBe(204);
      expect((await stopped)[0]).toBe(1000);
      expect(onStreamStopped).toHaveBeenCalledOnce();
      expect(timing()).toBeNull();
      expect(await callback('stream-stopped', stop.toISOString())).toBe(403);
    }, false);
  } finally { release(Buffer.from([3])); }
});

it('keeps callbacks unbound when a TwiML grant was issued but the voice dialogue never started', async () => {
  await withCall({}, async ({ socket, peer, grant, timing, callback }) => {
    const stop = new Date();
    const start = new Date(stop.getTime() - 1000);
    expect(await callback('stream-stopped', stop.toISOString())).toBe(204);
    expect(await callback('stream-started', start.toISOString())).toBe(204);
    const closed = once(socket, 'close');
    peer.start(grant.replace(/^./, (character) => character === '0' ? '1' : '0'));
    expect((await closed)[0]).toBe(1008);
    expect(timing()).toMatchObject({
      state: 'UNBOUND', localReadyAt: null, localDetachedAt: null, twilioStartedAt: null, twilioStoppedAt: null,
    });
  }, false);
});

it('keeps a missing start unresolved and rejects conflicting timing without overwriting the first value', async () => {
  const onStreamStopped = vi.fn<NonNullable<MediaStreamsDependencies['onStreamStopped']>>();
  await withCall({ onStreamStopped }, async ({ socket, timing, callback }) => {
    const stop = new Date();
    const start = new Date(stop.getTime() - 2000);
    const closed = once(socket, 'close');
    socket.close(1000);
    await closed;
    await vi.waitFor(() => expect(timing()?.localDetachedAt).not.toBeNull());
    expect(await callback('stream-stopped', stop.toISOString())).toBe(204);
    expect(onStreamStopped).not.toHaveBeenCalled();
    expect(await callback('stream-stopped', start.toISOString())).toBe(409);
    expect(await callback('stream-error', start.toISOString(), { StreamError: 'raw provider detail' })).toBe(204);
    expect(await callback('stream-started', start.toISOString())).toBe(409);
    expect(timing()?.twilioStoppedAt).toBe(stop.getTime());
    expect(onStreamStopped).not.toHaveBeenCalled();
    expect(JSON.stringify(timing())).not.toContain('raw provider detail');
  });
});

it('cancels local goodbye synthesis on disconnect and wipes the result if it arrives late', async () => {
  let complete!: (value: { goodbye: Buffer }) => void;
  const synthesis = new Promise<{ goodbye: Buffer }>((resolve) => { complete = resolve; });
  const onContactReady = vi.fn<ContactDialogueDependencies['onContactReady']>((_call, _submit, _signal) => synthesis);
  await withCall({ onContactReady }, async ({ socket, peer }) => {
    peer.sayYes();
    await vi.waitFor(() => expect(onContactReady).toHaveBeenCalledOnce());
    const [, , signal] = onContactReady.mock.calls[0]!;
    const closed = once(socket, 'close');
    socket.close(1000);
    await closed;
    await vi.waitFor(() => expect(signal.aborted).toBe(true));

    const goodbye = Buffer.from([2, 3]);
    complete({ goodbye });
    await vi.waitFor(() => expect(goodbye.equals(Buffer.alloc(2))).toBe(true));
    expect(peer.clips).toEqual([1]);
  });
});
