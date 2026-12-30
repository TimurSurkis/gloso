import { readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { makeLocalContactSpeech } from '../../src/infrastructure/local-voice-engines.js';
import { withCall } from '../helpers/signed-media-stream.js';

const manifestPath = process.env.GLOSO_NAME_RECORDINGS_MANIFEST;
const recording = z.strictObject({
  file: z.string().min(1),
  speechEndMs: z.number().int().positive().optional(),
});
const manifestSchema = z.array(z.strictObject({
  speaker: z.string().min(1),
  name: z.string().trim().min(1).max(80),
  first: recording.nullable(),
  retry: recording.optional(),
})).min(1);
type Recording = z.infer<typeof recording>;
type Trial = z.infer<typeof manifestSchema>[number];
type Outcome = 'correct' | 'wrong' | 'missing' | 'timeout' | 'error';

const question = 'Jak masz na imię?';
const confirmation = /^(.+)\. Czy potwierdzasz przekazanie/u;
const replyDeadlineMs = 12_000;
const maxRecordingBytes = 4 * 8000;

async function replay(
  root: string, clip: Recording, send: (frame: Buffer) => void,
): Promise<number> {
  const path = resolve(root, clip.file);
  const info = await stat(path).catch(() => { throw new Error('INVALID_PHONE_RECORDING'); });
  if (!info.isFile() || info.size === 0 || info.size > maxRecordingBytes) {
    throw new Error('INVALID_PHONE_RECORDING');
  }
  const audio = await readFile(path).catch(() => { throw new Error('INVALID_PHONE_RECORDING'); });
  const padded = Buffer.alloc(Math.ceil(audio.length / 160) * 160 + 4800, 0xff);
  try {
    const speechEndMs = clip.speechEndMs ?? audio.length / 8;
    if (speechEndMs > audio.length / 8 || audio.subarray(0, 4).toString('ascii') === 'RIFF') {
      throw new Error('INVALID_PHONE_RECORDING');
    }
    audio.copy(padded);
    const start = performance.now();
    for (let offset = 0; offset < padded.length; offset += 160) {
      const remaining = start + (offset + 160) / 8 - performance.now();
      if (remaining > 0) await sleep(remaining);
      send(padded.subarray(offset, offset + 160));
    }
    return start + speechEndMs;
  } finally {
    audio.fill(0);
    padded.fill(0);
  }
}

function exactName(value: string) {
  return value.trim().normalize('NFC').toLocaleLowerCase('pl');
}

function counts() {
  return { correct: 0, wrong: 0, missing: 0, timeout: 0, error: 0 };
}

function timings() {
  return { toRecognition: [] as number[], recognition: [] as number[], synthesis: [] as number[], toReadbackPacket: [] as number[] };
}

it.runIf(Boolean(manifestPath))('measures first and repeated spoken names through the signed local voice route',
  { timeout: 30 * 60_000 }, async () => {
    if (process.env.NODE_ENV !== 'test' || !manifestPath) throw new Error('NAME_PROBE_TEST_ONLY');
    const raw = await readFile(manifestPath, 'utf8').then((text) => JSON.parse(text) as unknown)
      .catch(() => { throw new Error('INVALID_NAME_RECORDINGS_MANIFEST'); });
    const manifest = manifestSchema.safeParse(raw);
    if (!manifest.success) throw new Error('INVALID_NAME_RECORDINGS_MANIFEST');
    const dictionary = JSON.parse(await readFile(new URL('../../scripts/polish-first-names.json', import.meta.url), 'utf8'));
    const dictionaryNames = new Set<string>([...dictionary.female, ...dictionary.male].map(exactName));
    const speech = await makeLocalContactSpeech({ piperBinary: process.env.VOICE_PIPER_BIN ?? '',
      piperModel: process.env.VOICE_PIPER_REPLY_MODEL ?? '',
      whisperSmallPort: Number(process.env.VOICE_WHISPER_SMALL_PORT ?? '8179') });
    const first = { inDictionary: counts(), outsideDictionary: counts() };
    const repeat = { afterSilence: counts(), afterMiss: counts(), afterWrongName: counts() };
    let firstFailuresWithoutMeasuredRepeat = 0;
    const firstLatency = timings();
    const repeatLatency = timings();

    async function run(trial: Trial) {
      const expected = exactName(trial.name);
      const onContactReady = vi.fn(async () => {});
      let recognitionStartedAt = 0;
      let recognitionMs = 0;
      let synthesisMs = 0;
      const reply: { outcome?: Outcome } = {};
      const synthesizeReply = async (text: string, signal: AbortSignal) => {
        const startedAt = performance.now();
        const audio = await speech.synthesizeReply(text, signal);
        synthesisMs = performance.now() - startedAt;
        const name = confirmation.exec(text)?.[1];
        reply.outcome = name === undefined ? (text === question ? 'missing' : 'error')
          : exactName(name) === expected ? 'correct' : 'wrong';
        return audio;
      };
      const setup = ['Tak.', 'Proszę przekazać zgłoszenie.'];
      const relay = vi.fn();
      const book = vi.fn();
      await withCall({ ...speech, onContactReady, synthesizeReply,
        async recognize(audio, signal, purpose) {
          const text = setup.shift();
          if (text !== undefined) return text;
          recognitionStartedAt = performance.now();
          const result = await speech.recognize(audio, signal, purpose);
          recognitionMs = performance.now() - recognitionStartedAt;
          return result;
        },
        structuredModel: { request: vi.fn()
          .mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'RELAY_REQUEST', intent: 'NEW_REQUEST',
            preferredTime: { kind: 'ANY' }, clientName: null, vehicle: { make: 'Skoda', model: 'Fabia' },
            problemDescription: 'Silnik nie działa.' }))
          .mockResolvedValueOnce(JSON.stringify({ version: 1, kind: 'CLARIFY_D078',
            missingFields: ['clientName'], reply: question })) },
        actionUseCases: { book, relay, availability: vi.fn() },
      }, async ({ socket, peer, grant }) => {
        peer.start(grant);
        await vi.waitFor(() => expect(peer.marks).toHaveLength(1), { timeout: replyDeadlineMs });
        peer.acknowledge(peer.marks[0]!);
        peer.sayYes();
        await vi.waitFor(() => expect(onContactReady).toHaveBeenCalledOnce());
        peer.sayYes();
        await vi.waitFor(() => expect(peer.marks).toHaveLength(2), { timeout: replyDeadlineMs });

        async function attempt(clip: Recording | null, latency: ReturnType<typeof timings>): Promise<Outcome> {
          const marks = peer.marks.length;
          delete reply.outcome;
          peer.acknowledge(peer.marks.at(-1)!);
          const speechEnd = clip ? await replay(dirname(manifestPath!), clip, peer.media) : undefined;
          try {
            await vi.waitFor(() => {
              if (socket.readyState !== socket.OPEN) return;
              if (peer.marks.length === marks) throw new Error('WAITING_FOR_NAME_REPLY');
            }, { timeout: replyDeadlineMs });
          } catch { return 'timeout'; }
          const outcome = reply.outcome;
          if (peer.marks.length === marks || outcome === undefined) return 'error';
          if (speechEnd !== undefined && (outcome === 'correct' || outcome === 'wrong')) {
            latency.toRecognition.push(Math.round(recognitionStartedAt - speechEnd));
            latency.recognition.push(Math.round(recognitionMs));
            latency.synthesis.push(Math.round(synthesisMs));
            latency.toReadbackPacket.push(Math.round(peer.lastClipAt - speechEnd));
          }
          return outcome;
        }

        const outcome = await attempt(trial.first, firstLatency);
        first[dictionaryNames.has(expected) ? 'inDictionary' : 'outsideDictionary'][outcome]++;
        if (outcome !== 'correct') {
          if ((outcome === 'missing' || outcome === 'wrong') && trial.retry) {
            const group = outcome === 'wrong' ? repeat.afterWrongName
              : trial.first === null ? repeat.afterSilence : repeat.afterMiss;
            group[await attempt(trial.retry, repeatLatency)]++;
          } else {
            firstFailuresWithoutMeasuredRepeat++;
          }
        }
        expect(book).not.toHaveBeenCalled();
        expect(relay).not.toHaveBeenCalled();
      }, false, 60_000);
    }

    for (const trial of manifest.data) await run(trial);
    const correct = first.inDictionary.correct + first.outsideDictionary.correct;
    const latencySummary = (samples: number[]) => {
      const sorted = samples.sort((a, b) => a - b);
      return sorted.length === 0 ? null : { samples: sorted.length,
        medianMs: sorted[Math.ceil(sorted.length * 0.5) - 1], p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1] };
    };
    const summarize = (group: ReturnType<typeof timings>) =>
      Object.fromEntries(Object.entries(group).map(([stage, samples]) => [stage, latencySummary(samples)]));
    console.log(JSON.stringify({
      trials: manifest.data.length, speakers: new Set(manifest.data.map(({ speaker }) => speaker)).size,
      first, firstPassPercent: Math.round(correct / manifest.data.length * 10_000) / 100,
      hits95Percent: correct * 100 >= manifest.data.length * 95,
      repeat, firstFailuresWithoutMeasuredRepeat,
      latencyMs: { first: summarize(firstLatency), repeat: summarize(repeatLatency) },
    }));
  });
