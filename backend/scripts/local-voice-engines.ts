import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { phoneAudioToWav, pcmToPhoneAudio } from './local-voice-audio.js';

const piperConfig = z.object({
  audio: z.object({ sample_rate: z.number().int().min(8000).max(48000) }),
  language: z.object({ code: z.literal('pl_PL') }),
});
const whisperResult = z.object({ text: z.string().trim().min(1) });
const chatResult = z.object({
  choices: z.tuple([z.object({
    message: z.object({ content: z.string().trim().min(1).max(2000) }),
    finish_reason: z.enum(['stop', 'length']),
  })]),
});

export const polishPhoneInitialPrompt =
  'Polski numer telefonu zapisany cyframi: 110 204 607. Z kodem kraju: +48 110 204 607.';

export type ChatTurn = { role: 'user' | 'assistant'; content: string };
export type ProbeErrorCode = 'BAD_CONFIGURATION' | 'PIPER_FAILED' | 'WHISPER_FAILED' | 'LOCAL_MODEL_FAILED';

export class ProbeFailure extends Error {
  constructor(readonly code: ProbeErrorCode) { super(code); }
}

export async function makePiper(binary: string, model: string) {
  if (!isAbsolute(binary) || !isAbsolute(model) || !model.endsWith('.onnx')) {
    throw new ProbeFailure('BAD_CONFIGURATION');
  }
  const config = await readFile(`${model}.json`, 'utf8')
    .then((text) => piperConfig.parse(JSON.parse(text)))
    .catch(() => { throw new ProbeFailure('BAD_CONFIGURATION'); });

  return async (text: string, signal?: AbortSignal): Promise<Buffer> => {
    signal?.throwIfAborted();
    const pcm = await new Promise<Buffer>((resolve, reject) => {
      const child = execFile(binary, ['--model', model, '--output-raw', '--sentence-silence', '0'],
        { encoding: 'buffer', timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024,
          signal, env: { PATH: process.env.PATH, LANG: 'C.UTF-8' } },
        (error, output) => error ? reject(new ProbeFailure('PIPER_FAILED')) : resolve(output));
      child.stdin?.on('error', () => reject(new ProbeFailure('PIPER_FAILED')));
      child.stdin?.end(`${text.replace(/\s+/g, ' ')}\n`);
    });
    try {
      if (pcm.length === 0 || pcm.length % 2 !== 0) throw new ProbeFailure('PIPER_FAILED');
      return pcmToPhoneAudio(pcm, config.audio.sample_rate);
    } finally { pcm.fill(0); }
  };
}

export async function transcribe(port: number, phone: Buffer, initialPrompt?: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const form = new FormData();
  const wav = phoneAudioToWav(phone);
  form.set('file', new Blob([wav], { type: 'audio/wav' }), 'utterance.wav');
  wav.fill(0); // Blob retains its own copy for the loopback request.
  form.set('response_format', 'json');
  form.set('language', 'pl');
  // Keep the text context local to this audio fragment.
  form.set('no_context', 'true');
  form.set('prompt', initialPrompt ?? '');
  try {
    const response = await postLocal(port, '/inference', form, signal);
    return whisperResult.parse(await response.json()).text;
  } catch {
    throw new ProbeFailure('WHISPER_FAILED');
  }
}

export async function generateReply(port: number, messages: readonly ChatTurn[]) {
  const body = JSON.stringify({ messages, temperature: 0, max_tokens: 48, stream: false });
  try {
    const response = await postLocal(port, '/v1/chat/completions', body);
    const { message, finish_reason: finishReason } = chatResult.parse(await response.json()).choices[0];
    return { text: message.content, truncated: finishReason === 'length' };
  } catch {
    throw new ProbeFailure('LOCAL_MODEL_FAILED');
  }
}

async function postLocal(port: number, path: string, body: FormData | string, signal?: AbortSignal): Promise<Response> {
  const timeout = AbortSignal.timeout(30_000);
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    body,
    ...(typeof body === 'string' ? { headers: { 'Content-Type': 'application/json' } } : {}),
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('LOCAL_ENGINE_REJECTED_REQUEST');
  }
  return response;
}
