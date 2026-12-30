import { expect, it, vi } from 'vitest';
import { createLocalVoiceIntentDialogue, localVoiceIntentHistoryLimits,
  type StructuredIntentRequest } from '../../src/infrastructure/local-voice-intent-dialogue.js';
import type { CallLocalVoiceActionPort } from '../../src/infrastructure/call-local-voice-action-port.js';

function fixture(request: StructuredIntentRequest, now?: () => Date) {
  const actions = {
    attemptBudget: 1 as const,
    availability: vi.fn(async () => ({ status: 'NO_SLOTS' as const })),
    book: vi.fn(async () => ({ status: 'INVALID_SLOT_REF' as const })),
    relay: vi.fn(async () => ({ status: 'ATTEMPT_ALREADY_USED' as const })),
    fallbackRelay: vi.fn(async () => ({ status: 'RELAY_NOT_ALLOWED' as const })),
    close: vi.fn(),
  } as unknown as CallLocalVoiceActionPort;
  const onClarify = vi.fn(async () => {});
  const onSlots = vi.fn(async () => {});
  const onConfirmSlot = vi.fn(async (_slot: unknown, _played: () => void, _reviewedName?: string) => {});
  const onConfirmRelay = vi.fn(async (_played: () => void, _reviewedName: string) => {});
  const onEnd = vi.fn(async () => {});
  const onAction = vi.fn(async () => {});
  const onFailure = vi.fn(async () => {});
  const onSecurityViolation = vi.fn();
  const controller = new AbortController();
  const dialogue = createLocalVoiceIntentDialogue({ request, actions, signal: controller.signal,
    onClarify, onSlots, onConfirmSlot, onEnd, onAction, onFailure, onSecurityViolation,
    onUnknownService: vi.fn(), onConfirmRelay,
    ...(now === undefined ? {} : { now }) });
  return { actions, onClarify, onConfirmSlot, onConfirmRelay, onEnd, onAction, onFailure, onSecurityViolation, dialogue };
}

it('fails closed on a model payload containing trusted identifiers without retry or action', async () => {
  const request = vi.fn(async () => JSON.stringify({ version: 1, kind: 'END_CALL', outcome: 'COMPLETED',
    tenant_id: 'forged' }));
  const f = fixture(request);
  await expect(f.dialogue.submit('finish')).resolves.toBe('SECURITY_VIOLATION');
  expect(request).toHaveBeenCalledOnce();
  expect(f.actions.close).toHaveBeenCalledOnce();
  expect(f.onSecurityViolation).toHaveBeenCalledOnce();
  expect(f.onFailure).not.toHaveBeenCalled();
  expect(f.onAction).not.toHaveBeenCalled();
});

it('re-prompts one invalid response once, then fails safely without dispatch', async () => {
  const request = vi.fn().mockResolvedValueOnce('not-json')
    .mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'END_CALL', outcome: 'ABANDONED' }));
  const f = fixture(request);
  await expect(f.dialogue.submit('please stop')).resolves.toBe('ENDED');
  expect(request).toHaveBeenCalledTimes(2);
  expect(f.onEnd).toHaveBeenCalledExactlyOnceWith('ABANDONED');
  expect(f.actions.book).not.toHaveBeenCalled();
});

it('treats length-truncated JSON as invalid and never dispatches its partial intent', async () => {
  const request = vi.fn().mockResolvedValueOnce({ text: '{"version":1,"kind":"RELAY_REQUEST"', truncated: true })
    .mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'END_CALL', outcome: 'COMPLETED' }));
  const f = fixture(request);
  await expect(f.dialogue.submit('end')).resolves.toBe('ENDED');
  expect(request).toHaveBeenCalledTimes(2);
  expect(f.actions.relay).not.toHaveBeenCalled();
  expect(f.onEnd).toHaveBeenCalledOnce();
});

it('gives the model a missing-field list and allows complete intake on a later caller turn', async () => {
  const booking = { version: 1, kind: 'BOOK_SLOT', slotRef: 'offered', clientName: 'Jan Testowy',
    vehicle: { make: 'Skoda', model: 'Fabia' }, problemDescription: 'Kontrolka oleju.' };
  const request = vi.fn<StructuredIntentRequest>()
    .mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'CHECK_AVAILABILITY', serviceName: null,
      rangeStart: '2030-01-01T10:00:00', rangeEnd: '2030-01-02T10:00:00' }))
    .mockResolvedValueOnce(JSON.stringify({ ...booking, problemDescription: '' }))
    .mockResolvedValueOnce('{"version":1,"kind":"CLARIFY_D078","missingFields":["problemDescription"],"reply":"Jaki jest problem?"}')
    .mockResolvedValueOnce(JSON.stringify(booking));
  const f = fixture(request);
  vi.mocked(f.actions.availability).mockResolvedValue({ status: 'SLOTS_AVAILABLE', truncated: false, nextRangeStart: null,
    slots: [{ slotRef: 'offered', startAt: '2030-01-01T10:00:00Z', endAt: '2030-01-01T11:00:00Z' }] });
  vi.mocked(f.actions.book).mockResolvedValue({ status: 'COMPLETED', action: 'BOOKING', result: 'BOOKED' });

  await expect(f.dialogue.submit('Proszę sprawdzić terminy.')).resolves.toBe('AVAILABILITY_CHECKED');
  await expect(f.dialogue.submit('Proszę o wizytę.')).resolves.toBe('CLARIFIED');
  const feedback = request.mock.calls[2]![0].at(-2);
  expect(feedback).toEqual({ role: 'assistant',
    content: '{"status":"INCOMPLETE_REQUEST","missing_fields":["problemDescription"]}' });
  expect(f.actions.book).not.toHaveBeenCalled();
  expect(f.actions.relay).not.toHaveBeenCalled();
  expect(f.dialogue.repairUsed).toBe(false);
  expect(f.onClarify).toHaveBeenCalledOnce();

  await expect(f.dialogue.submit('Kontrolka oleju.')).resolves.toBe('CONFIRMATION_REQUIRED');
  expect(f.actions.book).not.toHaveBeenCalled();
  f.onConfirmSlot.mock.calls[0]![1]();
  await expect(f.dialogue.submit('Nie, nazywam się Łucja Żak.')).resolves.toBe('CONFIRMATION_REQUIRED');
  expect(f.onConfirmSlot.mock.lastCall?.[2]).toBe('Łucja Żak');
  await expect(f.dialogue.submit('Tak.')).resolves.toBe('CONFIRMATION_REQUIRED');
  expect(f.actions.book).not.toHaveBeenCalled();
  f.onConfirmSlot.mock.calls[2]![1]();
  await expect(f.dialogue.submit('Tak.')).resolves.toBe('BOOKED');
  expect(f.actions.book).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    client_name: 'Łucja Żak', slotRef: 'offered',
  }));
  expect(request).toHaveBeenCalledTimes(4);
});

it.each(['', 'Nie wiem.'])('repeats the name prompt after %j and accepts a name on the next answer', async (firstAnswer) => {
  const request = vi.fn<StructuredIntentRequest>()
    .mockResolvedValueOnce('{"version":1,"kind":"CLARIFY_D078","missingFields":["clientName"],"reply":"Jak się nazywasz?"}')
    .mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'RELAY_REQUEST', intent: 'NEW_REQUEST',
      preferredTime: { kind: 'ANY' }, clientName: '[IMIE]', vehicle: { make: 'Skoda', model: 'Fabia' },
      problemDescription: 'Silnik nie działa.' }));
  const f = fixture(request);
  await expect(f.dialogue.submit('Proszę przekazać zgłoszenie.')).resolves.toBe('CLARIFIED');
  expect(f.dialogue.prepareCloudTurn({ transcript: 'Łucja Żak.', known: {} })).toEqual({ kind: 'REPEAT_NAME' });
  await expect(f.dialogue.submit(firstAnswer)).resolves.toBe('CLARIFIED');
  expect(f.onClarify).toHaveBeenNthCalledWith(2, 'Jak się nazywasz?', 'clientName');
  expect(f.actions.relay).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledOnce();
  await expect(f.dialogue.submit('Nazywam się Łucja Żak.')).resolves.toBe('CONFIRMATION_REQUIRED');
  expect(f.actions.relay).not.toHaveBeenCalled();
  expect(request.mock.calls[1]![0].at(-1)?.content).toMatch(/Caller input: \[IMIE\]$/);
  expect(JSON.stringify(request.mock.calls)).not.toContain('Łucja Żak');
  expect(f.dialogue.prepareCloudTurn({
    transcript: 'Nazywam się Łucja Żak.', known: {},
  })).toMatchObject({ kind: 'READY', body: { callerInput: '[IMIE]' } });
});

it('does not use a model-supplied name marker as a real name', async () => {
  const f = fixture(async () => JSON.stringify({ version: 1, kind: 'RELAY_REQUEST', intent: 'NEW_REQUEST',
    preferredTime: { kind: 'ANY' }, clientName: '[IMIE]', vehicle: { make: 'Skoda', model: 'Fabia' },
    problemDescription: 'Silnik nie działa.' }));
  await expect(f.dialogue.submit('Proszę przekazać zgłoszenie.')).resolves.toBe('MODEL_UNAVAILABLE');
  expect(f.actions.relay).not.toHaveBeenCalled();
  expect(f.actions.fallbackRelay).not.toHaveBeenCalled();
});

it('does not send a Relay request if the model supplies missing data without another caller turn', async () => {
  const relay = { version: 1, kind: 'RELAY_REQUEST', intent: 'NEW_REQUEST', preferredTime: { kind: 'ANY' },
    clientName: 'Jan Testowy', vehicle: { make: 'Skoda', model: 'Fabia' }, problemDescription: 'Kontrolka oleju.' };
  const request = vi.fn<StructuredIntentRequest>()
    .mockResolvedValueOnce(JSON.stringify({ ...relay, preferredTime: null }))
    .mockResolvedValueOnce(JSON.stringify(relay))
    .mockResolvedValueOnce(JSON.stringify(relay));
  const f = fixture(request);
  vi.mocked(f.actions.relay).mockResolvedValue({ status: 'COMPLETED', action: 'RELAY', result: 'RELAY_ACCEPTED_BY_PROVIDER' });

  await expect(f.dialogue.submit('Proszę przekazać zgłoszenie.')).resolves.toBe('INCOMPLETE_REQUEST');
  expect(f.actions.relay).not.toHaveBeenCalled();
  expect(f.actions.fallbackRelay).not.toHaveBeenCalled();
  expect(f.onAction).not.toHaveBeenCalled();
  expect(f.onFailure).not.toHaveBeenCalled();

  await expect(f.dialogue.submit('Godzina jest dowolna.')).resolves.toBe('CONFIRMATION_REQUIRED');
  const [played, name] = f.onConfirmRelay.mock.lastCall!;
  expect(name).toBe('Jan Testowy');
  expect(f.actions.relay).not.toHaveBeenCalled();
  played();
  await expect(f.dialogue.submit('Tak.')).resolves.toBe('RELAYED');
  expect(f.actions.relay).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ client_name: name }));
});

it('does not search a guessed window after an ambiguous Warsaw clock time', async () => {
  const ambiguous = { version: 1, kind: 'CHECK_AVAILABILITY', serviceName: null,
    rangeStart: '2030-10-27T02:30:00', rangeEnd: '2030-10-27T04:30:00' };
  const clarified = { ...ambiguous, rangeStart: '2030-10-27T03:30:00' };
  const request = vi.fn<StructuredIntentRequest>()
    .mockResolvedValueOnce(JSON.stringify(ambiguous))
    .mockResolvedValue(JSON.stringify(clarified));
  const f = fixture(request);

  await expect(f.dialogue.submit('Od drugiej trzydzieści.')).resolves.toBe('INCOMPLETE_REQUEST');
  expect(f.actions.availability).not.toHaveBeenCalled();
  expect(request.mock.calls[1]![0].at(-2)).toEqual({
    role: 'assistant', content: '{"status":"INCOMPLETE_REQUEST","missing_fields":["timeWindow"]}',
  });

  await expect(f.dialogue.submit('Od trzeciej trzydzieści.')).resolves.toBe('AVAILABILITY_CHECKED');
  expect(f.actions.availability).toHaveBeenCalledExactlyOnceWith({
    service_id: null, range_start: '2030-10-27T03:30:00.000+01:00',
    range_end: '2030-10-27T04:30:00.000+01:00', limit: 3,
  });
});

it.each([
  ['dzisiaj', '2030-10-27', '2030-10-28', '+02:00'],
  ['jutro', '2030-10-28', '2030-10-29', '+01:00'],
  ['po jutrze', '2030-10-29', '2030-10-30', '+01:00'],
])('grounds %s at the Warsaw date even when UTC is still on the previous day', async (word, day, next, offset) => {
  const request = vi.fn<StructuredIntentRequest>().mockResolvedValue(JSON.stringify({
    version: 1, kind: 'CHECK_AVAILABILITY', serviceName: 'wymiana oleju',
    rangeStart: `${day}T00:00:00`, rangeEnd: `${next}T00:00:00`,
  }));
  const f = fixture(request, () => new Date('2030-10-26T22:30:00Z'));
  await expect(f.dialogue.submit(`Sprawdź: wymiana oleju ${word}.`)).resolves.toBe('AVAILABILITY_CHECKED');
  expect(request.mock.calls[0]![0].at(-1)?.content).toContain(`Caller input: Sprawdź: wymiana oleju ${day}.`);
  expect(f.actions.availability).toHaveBeenCalledExactlyOnceWith({
    service_id: null, range_start: `${day}T00:00:00.000${offset}`, range_end: `${next}T00:00:00.000+01:00`, limit: 3,
  }, 'wymiana oleju');
});

it.each(['jutro', 'od jutra', 'jutro albo pojutrze', 'nie jutro'])(
  'does not search when a relative day is ambiguous or the model returns the wrong day: %s', async (word) => {
    const request = vi.fn<StructuredIntentRequest>()
      .mockResolvedValueOnce(JSON.stringify({
        version: 1, kind: 'CHECK_AVAILABILITY', serviceName: null,
        rangeStart: `${word === 'jutro' ? '2023-04-15' : '2030-01-02'}T09:00:00`,
        rangeEnd: '2030-01-02T10:00:00',
      }))
      .mockResolvedValueOnce('{"version":1,"kind":"CLARIFY_D078","missingFields":["timeWindow"],"reply":"Którego dnia?"}');
    const f = fixture(request, () => new Date('2030-01-01T10:00:00Z'));
    await expect(f.dialogue.submit(`Sprawdź terminy ${word}.`)).resolves.toBe('CLARIFIED');
    expect(request.mock.calls[1]![0].at(-2)).toEqual({
      role: 'assistant', content: '{"status":"INCOMPLETE_REQUEST","missing_fields":["timeWindow"]}',
    });
    expect(f.actions.availability).not.toHaveBeenCalled();
  },
);

it('does not confirm a previously offered slot when the caller says a different relative day', async () => {
  const request = vi.fn<StructuredIntentRequest>()
    .mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'CHECK_AVAILABILITY', serviceName: null,
      rangeStart: '2030-01-02T09:00:00', rangeEnd: '2030-01-02T10:00:00' }))
    .mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'BOOK_SLOT', slotRef: 'offered',
      clientName: 'Jan', vehicle: { make: 'Skoda', model: 'Fabia' }, problemDescription: 'Kontrolka oleju.' }))
    .mockResolvedValueOnce('{"version":1,"kind":"CLARIFY_D078","missingFields":["timeWindow"],"reply":"Którego dnia?"}');
  const f = fixture(request, () => new Date('2030-01-01T10:00:00Z'));
  vi.mocked(f.actions.availability).mockResolvedValue({ status: 'SLOTS_AVAILABLE', truncated: false, nextRangeStart: null,
    slots: [{ slotRef: 'offered', startAt: '2030-01-02T09:00:00+01:00', endAt: '2030-01-02T10:00:00+01:00' }] });
  await expect(f.dialogue.submit('Proszę o terminy jutro.')).resolves.toBe('AVAILABILITY_CHECKED');
  await expect(f.dialogue.submit('Ten sam termin, ale pojutrze.')).resolves.toBe('CLARIFIED');
  expect(f.onConfirmSlot).not.toHaveBeenCalled();
  expect(f.actions.book).not.toHaveBeenCalled();
  expect(request.mock.calls[2]![2]).toBe(false);
});

it.each([
  'Potrzebuję wymiany akumulatora.',
  'Potrzebna wymiana oleju i filtrów.',
  'Proszę o wymianę oleju i filtrów.',
  'Szukam terminu bez wymiany oleju.',
  'Chodzi o kontrolę, nie wymianę oleju.',
])('does not forward a service the caller did not request on its own: %s', async (transcript) => {
  const f = fixture(async () => JSON.stringify({
    version: 1, kind: 'CHECK_AVAILABILITY', serviceName: 'wymiana oleju',
    rangeStart: '2030-01-01T10:00:00', rangeEnd: '2030-01-02T10:00:00',
  }));
  await expect(f.dialogue.submit(transcript)).resolves.toBe('AVAILABILITY_CHECKED');
  expect(f.actions.availability).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ service_id: null }));
});

it.each([
  ['Proszę o wymianę oleju.', 'wymiana oleju'],
  ['Potrzebuję wymiany oleju.', 'wymiana oleju'],
  ['Proszę o wymianę oleju i filtrów.', 'wymiana oleju i filtrów'],
])('accepts a supported case form in the complete spoken label: %s', async (transcript, serviceName) => {
  const f = fixture(async () => JSON.stringify({
    version: 1, kind: 'CHECK_AVAILABILITY', serviceName,
    rangeStart: '2030-01-01T10:00:00', rangeEnd: '2030-01-02T10:00:00',
  }));
  await expect(f.dialogue.submit(transcript)).resolves.toBe('AVAILABILITY_CHECKED');
  expect(f.actions.availability).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ service_id: null }), serviceName);
});

it('allows one safe repair for an unknown call-local slotRef without an external action', async () => {
  const request = vi.fn().mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'BOOK_SLOT', slotRef: 'foreign',
    clientName: 'Jan', vehicle: { make: 'Skoda', model: 'Fabia' }, problemDescription: 'Kontrolka oleju.' }))
    .mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'END_CALL', outcome: 'ABANDONED' }));
  const f = fixture(request);
  await expect(f.dialogue.submit('book a slot')).resolves.toBe('ENDED');
  expect(request).toHaveBeenCalledTimes(2);
  expect(f.actions.book).not.toHaveBeenCalled();
  expect(f.onAction).not.toHaveBeenCalled();
  expect(f.onEnd).toHaveBeenCalledOnce();
});

it('uses only the gated NEW_REQUEST fallback after an invalid slotRef and a failed repair', async () => {
  const request = vi.fn().mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'BOOK_SLOT', slotRef: 'foreign',
    clientName: 'Jan', vehicle: { make: 'Skoda', model: 'Fabia' }, problemDescription: 'Kontrolka oleju.' }))
    .mockRejectedValueOnce(new Error('provider details must stay hidden'));
  const f = fixture(request);
  vi.mocked(f.actions.fallbackRelay).mockResolvedValue({ status: 'COMPLETED', action: 'RELAY',
    result: 'RELAY_ACCEPTED_BY_PROVIDER' });
  await expect(f.dialogue.submit('book a slot')).resolves.toBe('CONFIRMATION_REQUIRED');
  const [played, name] = f.onConfirmRelay.mock.lastCall!;
  expect(name).toBe('Jan');
  expect(f.actions.fallbackRelay).not.toHaveBeenCalled();
  await expect(f.dialogue.submit('Tak.')).resolves.toBe('CONFIRMATION_REQUIRED');
  played();
  expect(f.actions.fallbackRelay).not.toHaveBeenCalled();
  await expect(f.dialogue.submit('Tak.')).resolves.toBe('CONFIRMATION_REQUIRED');
  f.onConfirmRelay.mock.lastCall![0]();
  await expect(f.dialogue.submit('Tak.')).resolves.toBe('RELAYED');
  expect(f.actions.fallbackRelay).toHaveBeenCalledExactlyOnceWith({ intent: 'NEW_REQUEST',
    preferred_time: { kind: 'ANY' }, client_name: 'Jan', vehicle: { make: 'Skoda', model: 'Fabia' },
    problem_description: 'Kontrolka oleju.' });
  expect(f.onAction).toHaveBeenCalledOnce();
  expect(f.onFailure).not.toHaveBeenCalled();
});

it('does not send an unknown-service Relay when an invalid slot proposal cannot be repaired', async () => {
  const request = vi.fn<StructuredIntentRequest>()
    .mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'CHECK_AVAILABILITY', serviceName: null,
      rangeStart: '2030-01-01T10:00:00', rangeEnd: '2030-01-02T10:00:00' }))
    .mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'BOOK_SLOT', slotRef: 'not-offered',
      clientName: 'Jan', vehicle: { make: 'Skoda', model: 'Fabia' }, problemDescription: 'Kontrolka oleju.' }))
    .mockRejectedValueOnce(new Error('model unavailable'));
  const f = fixture(request);
  vi.mocked(f.actions.availability).mockResolvedValue({ status: 'RELAY_REQUIRED', reason: 'UNKNOWN_SERVICE' });
  vi.mocked(f.actions.fallbackRelay).mockResolvedValue({
    status: 'COMPLETED', action: 'RELAY', result: 'RELAY_ACCEPTED_BY_PROVIDER',
  });

  await expect(f.dialogue.submit('Proszę sprawdzić terminy.')).resolves.toBe('AVAILABILITY_CHECKED');
  await expect(f.dialogue.submit('Czy można to zarezerwować?')).resolves.toBe('MODEL_UNAVAILABLE');
  expect(f.actions.book).not.toHaveBeenCalled();
  expect(f.actions.fallbackRelay).not.toHaveBeenCalled();
  expect(f.actions.relay).not.toHaveBeenCalled();
});

it('allows at most two clarifications and then ends through safe failure handling', async () => {
  const response = JSON.stringify({ version: 1, kind: 'CLARIFY_D078', missingFields: ['service'], reply: 'Jaka usługa?' });
  const request = vi.fn(async () => response);
  const f = fixture(request);
  await expect(f.dialogue.submit('one')).resolves.toBe('CLARIFIED');
  await expect(f.dialogue.submit('two')).resolves.toBe('CLARIFIED');
  await expect(f.dialogue.submit('three')).resolves.toBe('MODEL_UNAVAILABLE');
  expect(f.onClarify).toHaveBeenCalledTimes(2);
  expect(f.onFailure).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledTimes(3);
});

it('does not expose model error details when a local engine fails', async () => {
  const request = vi.fn(async () => { throw new Error('phone PII; stderr; secret'); });
  const f = fixture(request);
  await expect(f.dialogue.submit('book')).resolves.toBe('MODEL_UNAVAILABLE');
  expect(f.onFailure).toHaveBeenCalledOnce();
  expect(JSON.stringify(f.onFailure.mock.calls)).not.toMatch(/PII|stderr|secret/);
  expect(f.actions.book).not.toHaveBeenCalled();
  expect(f.onSecurityViolation).not.toHaveBeenCalled();
});

it('keeps dialogue history within entry and UTF-8 byte caps and clears it on close', async () => {
  const request = vi.fn(async (_messages: readonly { role: 'user' | 'assistant'; content: string }[]) =>
    JSON.stringify({ version: 1, kind: 'CHECK_AVAILABILITY', serviceName: null,
    rangeStart: '2030-01-01T10:00:00', rangeEnd: '2030-01-02T10:00:00' }));
  const f = fixture(request);
  vi.mocked(f.actions.availability).mockImplementation(async () => ({ status: 'RELAY_REQUIRED',
    reason: 'R'.repeat(1_500) }));

  for (let index = 0; index < 40; index++) {
    await expect(f.dialogue.submit('check')).resolves.toBe('AVAILABILITY_CHECKED');
  }

  expect(f.dialogue.historyEntryCount).toBeLessThanOrEqual(localVoiceIntentHistoryLimits.maxEntries);
  expect(f.dialogue.historyByteCount).toBeLessThanOrEqual(localVoiceIntentHistoryLimits.maxBytes);
  for (const [messages] of request.mock.calls) {
    expect(messages.length).toBeLessThanOrEqual(localVoiceIntentHistoryLimits.maxEntries + 1);
    expect(messages.reduce((total, item) => total + Buffer.byteLength(item.content, 'utf8'), 0))
      .toBeLessThanOrEqual(localVoiceIntentHistoryLimits.maxBytes);
  }

  f.dialogue.close();
  expect(f.dialogue.historyEntryCount).toBe(0);
  expect(f.dialogue.historyByteCount).toBe(0);
  await expect(f.dialogue.submit('ignored after close')).resolves.toBe('CLOSED');
  expect(request).toHaveBeenCalledTimes(40);
});

it('keeps only the status when the availability reason is not recognized', async () => {
  const request = vi.fn(async (_messages: readonly { role: 'user' | 'assistant'; content: string }[]) =>
    JSON.stringify({ version: 1, kind: 'CHECK_AVAILABILITY', serviceName: null,
    rangeStart: '2030-01-01T10:00:00', rangeEnd: '2030-01-02T10:00:00' }));
  const f = fixture(request);
  vi.mocked(f.actions.availability).mockResolvedValue({ status: 'RELAY_REQUIRED', reason: 'Dane klienta: Łucja Żak' });
  await expect(f.dialogue.submit('check')).resolves.toBe('AVAILABILITY_CHECKED');
  await expect(f.dialogue.submit('check again')).resolves.toBe('AVAILABILITY_CHECKED');
  expect(request.mock.calls[1]![0][0]).toEqual({
    role: 'assistant', content: '{"status":"RELAY_REQUIRED"}',
  });
  expect(f.dialogue.prepareCloudTurn({
    transcript: 'Proszę przekazać zgłoszenie do warsztatu.', known: {},
  })).toMatchObject({
    kind: 'READY', body: { history: [{ status: 'RELAY_REQUIRED' }, { status: 'RELAY_REQUIRED' }] },
  });
});

it('keeps exact slot times in the current local offer and omits dates and clarification text from history', async () => {
  const search = JSON.stringify({ version: 1, kind: 'CHECK_AVAILABILITY', serviceName: null,
    rangeStart: '2030-01-01T10:00:00', rangeEnd: '2030-01-02T10:00:00' });
  const reply = 'Pani Łucjo Żak, jaka marka samochodu?';
  const request = vi.fn<StructuredIntentRequest>()
    .mockResolvedValueOnce(search)
    .mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'CLARIFY_D078', missingFields: ['vehicleMake'], reply }))
    .mockResolvedValueOnce(search)
    .mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'END_CALL', outcome: 'ABANDONED' }));
  const f = fixture(request);
  const slot = { slotRef: 'slot-one', startAt: '2030-01-01T13:00:00.000Z', endAt: '2030-01-01T14:00:00.000Z' };
  vi.mocked(f.actions.availability)
    .mockResolvedValueOnce({ status: 'SLOTS_AVAILABLE', slots: [slot], truncated: true,
      nextRangeStart: '2030-01-01T13:30:00.000Z' })
    .mockResolvedValueOnce({ status: 'NO_SLOTS' });

  await expect(f.dialogue.submit('Sprawdź terminy.')).resolves.toBe('AVAILABILITY_CHECKED');
  await expect(f.dialogue.submit('Czy pasuje ten o czternastej?')).resolves.toBe('CLARIFIED');
  expect(f.onClarify).toHaveBeenCalledExactlyOnceWith(reply);
  const activeOffer = request.mock.calls[1]![0].at(-2);
  expect(JSON.parse(activeOffer!.content)).toMatchObject({ status: 'SLOTS_AVAILABLE', slots: [slot] });
  expect(f.dialogue.prepareCloudTurn({
    transcript: 'Pierwszy termin, nazywam się Łucja Żak, Skoda Fabia, silnik nie działa.',
    known: { name: ['Łucja Żak'], make: ['Skoda'], model: ['Fabia'] },
  })).toEqual({
    kind: 'READY',
    body: {
      version: 1,
      callerInput: 'Pierwszy termin. [IMIE] [MARKA] [MODEL] Silnik nie działa.',
      offeredSlots: [1],
      history: [
        { status: 'SLOTS_AVAILABLE' },
        { version: 1, kind: 'CLARIFY_D078', missingFields: ['vehicleMake'] },
      ],
    },
  });
  expect(request).toHaveBeenCalledTimes(2);
  expect(f.actions.book).not.toHaveBeenCalled();
  await expect(f.dialogue.submit('Sprawdź nowe terminy.')).resolves.toBe('AVAILABILITY_CHECKED');
  expect(f.dialogue.prepareCloudTurn({ transcript: 'Do widzenia.', known: {} }))
    .toMatchObject({ kind: 'READY', body: { offeredSlots: [] } });
  await expect(f.dialogue.submit('Do widzenia.')).resolves.toBe('ENDED');
  expect(f.dialogue.prepareCloudTurn({ transcript: 'Do widzenia.', known: {} })).toEqual({ kind: 'CLOSED' });
  const messages = request.mock.calls[3]![0];
  expect(messages.slice(0, -1)).toEqual([
    { role: 'assistant', content: '{"status":"SLOTS_AVAILABLE","slots":[{"slotRef":"slot-one"}],"truncated":true}' },
    { role: 'assistant', content: '{"version":1,"kind":"CLARIFY_D078","missingFields":["vehicleMake"]}' },
    { role: 'assistant', content: '{"status":"NO_SLOTS"}' },
  ]);
  expect(JSON.stringify(messages)).not.toMatch(/2030-01|Łucjo/);
});
