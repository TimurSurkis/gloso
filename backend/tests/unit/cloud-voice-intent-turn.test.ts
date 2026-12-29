import { expect, it } from 'vitest';
import { prepareCloudVoiceIntentTurn } from '../../src/infrastructure/cloud-voice-intent-turn.js';

it('projects Calendar input and history onto fixed markers, codes and spoken positions', () => {
  const history = [
    { status: 'SLOTS_AVAILABLE', slots: [{ slotRef: 'slot-one', startAt: '2030-01-02T09:00:00Z' }],
      nextRangeStart: '2030-01-02T09:30:00Z' },
    { status: 'INCOMPLETE_REQUEST', missing_fields: ['timeWindow'], error: 'SDK request failed for Łucja Żak' },
    { status: 'INCOMPLETE_REQUEST', missing_fields: ['Łucja Żak'] },
    { status: 'RELAY_REQUIRED', reason: 'UNKNOWN_SERVICE', providerMessage: 'Dane klienta: Łucja Żak' },
    { status: 'SDK request failed for Łucja Żak' },
  ].map((entry) => ({ content: JSON.stringify(entry) }));
  expect(prepareCloudVoiceIntentTurn({
    transcript: 'Sprawdź terminy na wymianę oleju 2 stycznia 2030 od 09:00 do 17:00.',
    known: { service: ['wymianę oleju'], date: ['2 stycznia 2030'], time: ['09:00', '17:00'] },
  }, [...history, { content: 'SDK request failed for Łucja Żak' }], 2)).toEqual({
    kind: 'READY',
    body: {
      version: 1,
      callerInput: 'Sprawdź terminy na [USLUGA] [DATA] od [GODZINA] do [GODZINA].',
      offeredSlots: [1, 2],
      history: [
        { status: 'SLOTS_AVAILABLE' },
        { status: 'INCOMPLETE_REQUEST', missing_fields: ['timeWindow'] },
        { status: 'RELAY_REQUIRED', reason: 'UNKNOWN_SERVICE' },
      ],
    },
  });
});

it('never builds a request with an uncertain field or an unrecognized part of Relay intake', () => {
  const transcript = 'Proszę przekazać zgłoszenie do warsztatu. Nazywam się Łucja Żak. '
    + 'W Skodzie Fabii piszczą hamulce. Termin dowolny.';
  const known = { name: ['Łucja Żak'], make: ['Skodzie'], model: ['Fabii'] };
  expect(prepareCloudVoiceIntentTurn({ transcript, known, uncertainField: 'name' }, [], 0))
    .toEqual({ kind: 'REPEAT_NAME' });
  expect(prepareCloudVoiceIntentTurn({ transcript, known, uncertainField: 'phone' }, [], 0))
    .toEqual({ kind: 'REPEAT_PHONE' });
  for (const extra of [' Adres odbioru to Testowa 14.', ' [TELEFON]', ' Zadzwoń pod 202-555-0190.']) {
    expect(prepareCloudVoiceIntentTurn({ transcript: transcript + extra, known }, [], 0))
      .toEqual({ kind: 'REPEAT_DESCRIPTION' });
  }
  const corrected = transcript.replace('Łucja Żak', 'Łucja Nowak');
  const first = prepareCloudVoiceIntentTurn({ transcript, known }, [], 0);
  expect(first).toEqual({
    kind: 'READY',
    body: {
      version: 1,
      callerInput: 'Proszę przekazać zgłoszenie do warsztatu. [IMIE] W [MARKA] [MODEL] piszczą hamulce. Termin dowolny.',
      offeredSlots: [],
      history: [],
    },
  });
  expect(prepareCloudVoiceIntentTurn({ transcript: corrected, known: { ...known, name: ['Łucja Nowak'] } }, [], 0))
    .toEqual(first);
});
