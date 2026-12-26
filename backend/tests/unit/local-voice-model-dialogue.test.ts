import { expect, it, vi } from 'vitest';
import { createLocalVoiceModelDialogue } from '../../src/infrastructure/local-voice-model-dialogue.js';

it('sends only masked text to the model, including vehicle details embedded in the problem and corrected history', async () => {
  const model = vi.fn(async () => 'Synthetic model response: Żaneta Testowa');
  const dialogue = createLocalVoiceModelDialogue(model);
  const known = {
    name: ['Żaneta Testowa'],
    phone: ['+1 202 555 0190'],
    make: ['Skoda', 'Skodzie'],
    model: ['Fabia', 'Fabii'],
    registration: ['TEST 123'],
    vin: ['TST00000000000000'],
    date: ['15 stycznia'],
    time: ['16:30'],
  };
  await expect(dialogue.submit({
    transcript: 'Nazywam się, Żaneta Testowa. Mój numer to +1 202 555 0190. W Skodzie Fabii piszczą hamulce. '
      + 'Numer rejestracyjny to TEST 123. VIN to TST00000000000000. Pasuje mi 15 stycznia o 16:30.',
    known,
  })).resolves.toMatchObject({ kind: 'MODEL_REPLY' });
  await expect(dialogue.submit({
    transcript: 'Mój nowy numer to +1 202 555 0191. Samochód nie odpala.',
    known: { ...known, phone: ['+1 202 555 0191'] },
  })).resolves.toMatchObject({ kind: 'MODEL_REPLY' });

  const first = { role: 'user', content: '[IMIE] [TELEFON] W [MARKA] [MODEL] piszczą hamulce. [REJESTRACJA] [VIN] [DATA] [GODZINA]' };
  expect(model).toHaveBeenNthCalledWith(1, [first], expect.any(AbortSignal));
  expect(model).toHaveBeenNthCalledWith(2, [
    first, { role: 'user', content: '[TELEFON] Samochód nie odpala.' },
  ], expect.any(AbortSignal));
});

it('keeps unrecognized descriptions, forged placeholders, and ambiguous fields out of later requests', async () => {
  const model = vi.fn(async () => 'reply');
  const dialogue = createLocalVoiceModelDialogue(model);
  const known = { make: ['Skodzie'], model: ['Fabii'] };
  for (const transcript of [
    'W Toyocie Yaris piszczą hamulce.',
    'W [MARKA] [MODEL] piszczą hamulce.',
    'W Skodzie Fabii piszczą hamulce. Adres odbioru to Testowa 14.',
    'Mój numer to 202-555-0190.',
  ]) {
    await expect(dialogue.submit({ transcript, known })).resolves.toEqual({ kind: 'REPEAT_DESCRIPTION' });
  }
  await expect(dialogue.submit({
    transcript: 'W Skodzie Fabii piszczą hamulce.', known: { ...known, name: ['Fabii'] },
  })).resolves.toEqual({ kind: 'REPEAT_DESCRIPTION' });
  await expect(dialogue.submit({ transcript: 'Nazywam się Żaneta Testowa.', known: {}, uncertainField: 'name' }))
    .resolves.toEqual({ kind: 'REPEAT_NAME' });
  await expect(dialogue.submit({
    transcript: 'Nazywam się Żaneta Testowo.', known: { name: ['Żaneta Testowa'] },
  })).resolves.toEqual({ kind: 'REPEAT_NAME' });
  await expect(dialogue.submit({ transcript: 'Mój numer to 202-555-0190.', known: {}, uncertainField: 'phone' }))
    .resolves.toEqual({ kind: 'REPEAT_PHONE' });
  expect(model).not.toHaveBeenCalled();

  await dialogue.submit({ transcript: 'Piszczą hamulce.', known: {} });
  expect(model).toHaveBeenCalledExactlyOnceWith([{ role: 'user', content: 'Piszczą hamulce.' }], expect.any(AbortSignal));
});

it('keeps prior turns separate for calls that use the same model', async () => {
  const model = vi.fn(async () => 'reply');
  const firstCall = createLocalVoiceModelDialogue(model);
  const secondCall = createLocalVoiceModelDialogue(model);

  await firstCall.submit({ transcript: 'Samochód nie odpala.', known: {} });
  await secondCall.submit({ transcript: 'Świeci się kontrolka oleju.', known: {} });
  firstCall.close();
  await expect(firstCall.submit({ transcript: 'Piszczą hamulce.', known: {} })).resolves.toEqual({ kind: 'CLOSED' });
  await secondCall.submit({ transcript: 'Piszczą hamulce.', known: {} });

  const second = { role: 'user', content: 'Świeci się kontrolka oleju.' };
  expect(model).toHaveBeenNthCalledWith(2, [second], expect.any(AbortSignal));
  expect(model).toHaveBeenNthCalledWith(3, [second, { role: 'user', content: 'Piszczą hamulce.' }], expect.any(AbortSignal));
  expect(model).toHaveBeenCalledTimes(3);
});

it('serializes turns and discards a late response when the call closes', async () => {
  let answer!: (text: string) => void;
  const reply = new Promise<string>((resolve) => { answer = resolve; });
  const model = vi.fn((_messages: unknown, _signal: AbortSignal) => reply);
  const dialogue = createLocalVoiceModelDialogue(model);
  const turn = { transcript: 'Piszczą hamulce.', known: {} };

  const pending = dialogue.submit(turn);
  await expect(dialogue.submit(turn)).resolves.toEqual({ kind: 'BUSY' });
  dialogue.close();
  expect(model.mock.calls[0]![1].aborted).toBe(true);
  answer('late response');
  await expect(pending).resolves.toEqual({ kind: 'CLOSED' });
  expect(model).toHaveBeenCalledTimes(1);
});
