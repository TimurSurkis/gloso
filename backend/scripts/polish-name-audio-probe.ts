import { once } from 'node:events';
import { decodeMuLaw, encodeMuLaw, phoneAudioToWav } from './local-voice-audio.js';
import { makePiper } from './local-voice-engines.js';

// Synthetic test cases only. The name dictionary is selected independently from public frequencies.
const names = [
  'Małgorzata', 'Agnieszka', 'Iga', 'Olha', 'Krzysztof', 'Wojciech', 'Mikołaj', 'Oleksandr',
  'Róża', 'Kalina', 'Jagna', 'Mila', 'Błażej', 'Dobromir', 'Bohdan', 'Nazar',
];
const additionalNames = ['Eustachy', 'Lucjan', 'Boguchwała', 'Malwina', 'Yelyzaveta', 'Valentyna', 'Noémie', 'Chinonso'];

function addNoise(audio: Buffer): Buffer {
  const pcm = Array.from(audio, decodeMuLaw);
  const rms = Math.sqrt(pcm.reduce((sum, sample) => sum + sample ** 2, 0) / pcm.length);
  const peak = Math.sqrt(3) * rms / 10 ** (15 / 20);
  let state = 17;
  return Buffer.from(pcm.map((sample) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return encodeMuLaw(Math.round(sample + peak * (state / 2 ** 31 - 1)));
  }));
}

async function main() {
  const binary = process.env.VOICE_PIPER_BIN ?? '';
  const voices = [process.env.VOICE_PIPER_FIXTURE_MODEL ?? '', process.env.VOICE_PIPER_REPLY_MODEL ?? ''];
  if (voices[0] === voices[1]) throw new Error('TWO_DIFFERENT_POLISH_VOICES_REQUIRED');
  for (const voice of voices) {
    const speak = await makePiper(binary, voice);
    for (const name of process.argv.includes('--extended') ? [...names, ...additionalNames] : names) {
      for (const [form, text] of [['bare', `${name}.`], ['phrase', `Mam na imię ${name}.`]] as const) {
        const audio = await speak(text);
        for (const [condition, speech] of [['clean', audio], ['noise', addNoise(audio)]] as const) {
          const clip = Buffer.concat([speech, Buffer.alloc(4800, 0xff)]);
          const wav = phoneAudioToWav(clip).toString('base64');
          if (!process.stdout.write(`${JSON.stringify({ name, form, condition, wav })}\n`)) {
            await once(process.stdout, 'drain');
          }
        }
      }
    }
  }
}

if (process.env.NODE_ENV === 'production') {
  console.error('LOCAL_VOICE_PROBE_PRODUCTION_DISABLED');
  process.exitCode = 1;
} else {
  main().catch(() => {
    console.error('POLISH_NAME_AUDIO_PROBE_FAILED');
    process.exitCode = 1;
  });
}
