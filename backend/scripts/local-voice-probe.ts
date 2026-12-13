import { performance } from 'node:perf_hooks';
import { firstAudibleSample, markSyntheticSpeechEnd, replaySyntheticPhoneAudio } from './local-voice-audio.js';
import { generateReply, makePiper, polishPhoneInitialPrompt, ProbeFailure, transcribe } from './local-voice-engines.js';
import type { ChatTurn } from './local-voice-engines.js';

// Only built-in synthetic utterances enter this probe. It does not accept recordings or caller input.
const fixtures = [
  { id: 'vehicle', text: 'Co oznacza kontrolka oleju w Skodzie Fabii?', expected: /\bskodzie fabii\b/ },
  { id: 'vehicle-follow-up', text: 'Czy mogę wtedy jechać dalej?', expected: /\bjechac dalej\b/ },
  { id: 'date', text: 'Czy pierwszy kwietnia wypada w środę?', expected: /\b(?:pierwszy|1) kwietnia\b/ },
  { id: 'name', text: 'Nazywam się Żaneta Testowa, jak się do mnie zwracać?', expected: /\bzaneta testowa\b/ },
  { id: 'phone', text: 'Czy numer zero zero zero, jeden dwa trzy, cztery pięć sześć jest prawidłowy?',
    expected: /\b000123456\b|\bzero zero zero jeden dwa trzy cztery piec szesc\b/ },
] as const;

function port(value: string | undefined, defaultPort: number): number {
  if (value === undefined) return defaultPort;
  if (!/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65535) throw new ProbeFailure('BAD_CONFIGURATION');
  return Number(value);
}

function normalizeTranscript(text: string): string {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/ł/g, 'l').replace(/[^\p{L}\d]+/gu, ' ').trim()
    .replace(/(?<=\d) (?=\d)/g, '');
}

async function main() {
  const models = [
    { name: 'base', port: port(process.env.VOICE_WHISPER_BASE_PORT, 8178) },
    { name: 'small', port: port(process.env.VOICE_WHISPER_SMALL_PORT, 8179) },
  ] as const;
  const modelPort = port(process.env.VOICE_LOCAL_MODEL_PORT, 8180);
  if (new Set([models[0].port, models[1].port, modelPort]).size !== 3) {
    throw new ProbeFailure('BAD_CONFIGURATION');
  }
  const piper = process.env.VOICE_PIPER_BIN ?? '';
  const [makeFixture, speakReply] = await Promise.all([
    makePiper(piper, process.env.VOICE_PIPER_FIXTURE_MODEL ?? ''),
    makePiper(piper, process.env.VOICE_PIPER_REPLY_MODEL ?? ''),
  ]);
  const corpus = [];
  for (const fixture of fixtures) {
    const audio = await makeFixture(fixture.text);
    corpus.push({ ...fixture, audio, speechEnd: markSyntheticSpeechEnd(audio) });
  }

  for (const model of models) {
    const history: ChatTurn[] = [];
    for (const fixture of corpus) {
      const utterance = await replaySyntheticPhoneAudio(fixture.audio, fixture.speechEnd);
      if (utterance.phone.length < fixture.speechEnd) {
        console.log(JSON.stringify({ model: model.name, fixture: fixture.id, outcome: 'EARLY_ENDPOINT' }));
        continue;
      }
      const initialPrompt = fixture.id === 'phone' ? polishPhoneInitialPrompt : undefined;
      const text = await transcribe(model.port, utterance.phone, initialPrompt);
      const transcribedAt = performance.now();
      const userTurn = { role: 'user', content: text } as const;
      const reply = await generateReply(modelPort, [...history, userTurn]);
      const generatedAt = performance.now();
      const phoneAudio = await speakReply(reply.text);
      const audioReadyAt = performance.now();
      const playbackStartAt = audioReadyAt + firstAudibleSample(phoneAudio) / 8;
      history.push(userTurn, { role: 'assistant', content: reply.text });

      console.log(JSON.stringify({
        model: model.name,
        fixture: fixture.id,
        controlMatched: fixture.expected.test(normalizeTranscript(text)),
        endpointMs: Math.round(utterance.detectedAt - utterance.referenceEndAt),
        whisperMs: Math.round(transcribedAt - utterance.detectedAt),
        generationMs: Math.round(generatedAt - transcribedAt),
        synthesisMs: Math.round(audioReadyAt - generatedAt),
        estimatedAudibleMs: Math.round(playbackStartAt - utterance.referenceEndAt),
        generationTruncated: reply.truncated,
      }));
    }
  }
}

if (process.env.NODE_ENV === 'production') {
  console.error('LOCAL_VOICE_PROBE_PRODUCTION_DISABLED');
  process.exitCode = 1;
} else {
  main().catch((error: unknown) => {
    console.error(error instanceof ProbeFailure ? error.code : 'LOCAL_VOICE_PROBE_FAILED');
    process.exitCode = 1;
  });
}
