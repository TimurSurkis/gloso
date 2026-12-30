import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import type { ContactDialogueDependencies, ContactPrompt } from './twilio-contact-dialogue.js';
import { twilioGoodbyeText } from './twilio-voice-api.js';
import { phoneAudioToWav, pcmToPhoneAudio } from './local-voice-audio.js';
import { LocalIntentSchema } from './local-voice-intent-schema.js';

const piperConfig = z.object({
  audio: z.object({ sample_rate: z.number().int().min(8_000).max(48_000) }),
  language: z.object({ code: z.literal('pl_PL') }),
});
const whisperResult = z.object({ text: z.string().trim().max(2_000) });
const chatResult = z.object({
  choices: z.tuple([z.object({
    message: z.object({ content: z.string().trim().min(1).max(2_000) }),
    finish_reason: z.enum(['stop', 'length']),
  })]),
});

// Constrain the shape during generation. The backend still validates formats
// and refinements that the local engine's grammar cannot express.
function intentResponseFormat(schema: z.ZodType) {
  const { $schema: _schemaDialect, ...shape } = z.toJSONSchema(schema, {
    io: 'input',
    override: ({ jsonSchema }) => {
      delete jsonSchema.pattern;
      delete jsonSchema.format;
    },
  });
  return { type: 'json_schema', json_schema: { name: 'LocalIntent', schema: shape } } as const;
}

const localIntentResponseFormat = intentResponseFormat(LocalIntentSchema);
const [firstBeforeOffers, ...otherBeforeOffers] = LocalIntentSchema.options
  .filter((option) => option.shape.kind.value !== 'BOOK_SLOT');
if (firstBeforeOffers === undefined) throw new Error('LOCAL_INTENT_SCHEMA_EMPTY');
const localIntentBeforeOffersResponseFormat = intentResponseFormat(z.discriminatedUnion('kind',
  [firstBeforeOffers, ...otherBeforeOffers]));

export const localVoiceEngineLimits = Object.freeze({
  piperTimeoutMs: 20_000,
  piperMaxOutputBytes: 2 * 1024 * 1024,
  piperMaxConfigBytes: 16 * 1024,
  httpTimeoutMs: 30_000,
  whisperMaxResponseBytes: 16 * 1024,
  localModelMaxRequestBytes: 32 * 1024,
  localModelMaxResponseBytes: 16 * 1024,
  localIntentMaxTokens: 512,
  maxPromptChars: 2_000,
  maxMessages: 32,
});

export const polishPhoneInitialPrompt =
  'Polski numer telefonu zapisany cyframi: 110 204 607. Z kodem kraju: +48 110 204 607.';

export type ChatTurn = { role: 'user' | 'assistant'; content: string };
export type ProbeErrorCode = 'BAD_CONFIGURATION' | 'PIPER_FAILED' | 'WHISPER_FAILED' | 'LOCAL_MODEL_FAILED';

export class ProbeFailure extends Error {
  constructor(readonly code: ProbeErrorCode) {
    super(code);
    this.name = 'ProbeFailure';
  }
}

export type PiperProcessOptions = {
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
};
export type PiperProcessRunner = (
  binary: string, args: readonly string[], input: string, options: PiperProcessOptions,
) => Promise<Buffer>;

/** Runs one bounded child process; stdout, stderr and OS errors never escape. */
export async function runPiperProcess(
  binary: string,
  args: readonly string[],
  input: string,
  options: PiperProcessOptions,
): Promise<Buffer> {
  if (!isAbsolute(binary) || !Number.isInteger(options.timeoutMs) || options.timeoutMs < 1
    || options.timeoutMs > localVoiceEngineLimits.piperTimeoutMs
    || !Number.isInteger(options.maxOutputBytes) || options.maxOutputBytes < 1
    || options.maxOutputBytes > localVoiceEngineLimits.piperMaxOutputBytes
    || options.signal?.aborted) throw new ProbeFailure('PIPER_FAILED');

  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    let child: ReturnType<typeof execFile> | undefined;
    const fail = () => {
      if (settled) return;
      settled = true;
      child?.kill('SIGKILL');
      reject(new ProbeFailure('PIPER_FAILED'));
    };
    try {
      child = execFile(binary, [...args], {
        encoding: 'buffer',
        timeout: options.timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: options.maxOutputBytes,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        env: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
      }, (error, output) => {
        if (error || !Buffer.isBuffer(output) || output.length === 0 || output.length > options.maxOutputBytes) {
          if (Buffer.isBuffer(output)) output.fill(0);
          fail();
          return;
        }
        if (settled) { output.fill(0); return; }
        settled = true;
        resolve(output);
      });
      child.stdin?.on('error', fail);
      if (child.stdin === null) fail();
      else child.stdin.end(input);
    } catch {
      fail();
    }
  });
}

export function createPiperSynthesizer(
  binary: string,
  model: string,
  sampleRate: number,
  runProcess: PiperProcessRunner = runPiperProcess,
) {
  if (!isAbsolute(binary) || !isAbsolute(model) || !model.endsWith('.onnx')
    || !Number.isInteger(sampleRate) || sampleRate < 8_000 || sampleRate > 48_000) {
    throw new ProbeFailure('BAD_CONFIGURATION');
  }

  return async (text: string, signal?: AbortSignal): Promise<Buffer> => {
    if (signal?.aborted || typeof text !== 'string' || text.trim().length === 0
      || text.length > localVoiceEngineLimits.maxPromptChars) throw new ProbeFailure('PIPER_FAILED');
    let pcm: Buffer | undefined;
    try {
      pcm = await runProcess(binary, ['--model', model, '--output-raw', '--sentence-silence', '0'],
        `${text.replace(/\s+/g, ' ')}\n`, {
          timeoutMs: localVoiceEngineLimits.piperTimeoutMs,
          maxOutputBytes: localVoiceEngineLimits.piperMaxOutputBytes,
          ...(signal === undefined ? {} : { signal }),
        });
      if (pcm.length === 0 || pcm.length % 2 !== 0 || pcm.length > localVoiceEngineLimits.piperMaxOutputBytes) {
        throw new ProbeFailure('PIPER_FAILED');
      }
      return pcmToPhoneAudio(pcm, sampleRate);
    } catch {
      throw new ProbeFailure('PIPER_FAILED');
    } finally { pcm?.fill(0); }
  };
}

export async function makePiper(binary: string, model: string) {
  if (!isAbsolute(binary) || !isAbsolute(model) || !model.endsWith('.onnx')) {
    throw new ProbeFailure('BAD_CONFIGURATION');
  }
  try {
    const configPath = `${model}.json`;
    const metadata = await stat(configPath);
    if (!metadata.isFile() || metadata.size > localVoiceEngineLimits.piperMaxConfigBytes) {
      throw new ProbeFailure('BAD_CONFIGURATION');
    }
    const text = await readFile(configPath, 'utf8');
    if (Buffer.byteLength(text, 'utf8') > localVoiceEngineLimits.piperMaxConfigBytes) {
      throw new ProbeFailure('BAD_CONFIGURATION');
    }
    const config = piperConfig.parse(JSON.parse(text));
    return createPiperSynthesizer(binary, model, config.audio.sample_rate);
  } catch {
    throw new ProbeFailure('BAD_CONFIGURATION');
  }
}

async function requestTranscript(
  port: number,
  phone: Buffer,
  initialPrompt?: string,
  signal?: AbortSignal,
  timeoutMs: number = localVoiceEngineLimits.httpTimeoutMs,
): Promise<string> {
  try {
    if (signal?.aborted || (initialPrompt !== undefined && initialPrompt.length > localVoiceEngineLimits.maxPromptChars)) {
      throw new ProbeFailure('WHISPER_FAILED');
    }
    const form = new FormData();
    const wav = phoneAudioToWav(phone);
    try { form.set('file', new Blob([wav], { type: 'audio/wav' }), 'utterance.wav'); }
    finally { wav.fill(0); }
    form.set('response_format', 'json');
    form.set('language', 'pl');
    form.set('no_context', 'true');
    form.set('prompt', initialPrompt ?? '');
    const responseText = await postLocal(port, '/inference', form, localVoiceEngineLimits.whisperMaxResponseBytes,
      'WHISPER_FAILED', signal, timeoutMs);
    return whisperResult.parse(JSON.parse(responseText)).text;
  } catch {
    throw new ProbeFailure('WHISPER_FAILED');
  }
}

export async function transcribe(
  port: number,
  phone: Buffer,
  initialPrompt?: string,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<string> {
  const text = await requestTranscript(port, phone, initialPrompt, signal, timeoutMs);
  if (text === '') throw new ProbeFailure('WHISPER_FAILED');
  return text;
}

export async function generateReply(
  port: number,
  messages: readonly ChatTurn[],
  signal?: AbortSignal,
  timeoutMs: number = localVoiceEngineLimits.httpTimeoutMs,
  maxTokens: number = 48,
  responseFormat?: typeof localIntentResponseFormat,
) {
  try {
    if (signal?.aborted || !Array.isArray(messages) || messages.length < 1
      || messages.length > localVoiceEngineLimits.maxMessages
      || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > localVoiceEngineLimits.localIntentMaxTokens
      || messages.some((message) => (message.role !== 'user' && message.role !== 'assistant')
        || typeof message.content !== 'string' || message.content.length > localVoiceEngineLimits.maxPromptChars)) {
      throw new ProbeFailure('LOCAL_MODEL_FAILED');
    }
    const body = JSON.stringify({ messages, temperature: 0, max_tokens: maxTokens, stream: false,
      response_format: responseFormat });
    if (Buffer.byteLength(body, 'utf8') > localVoiceEngineLimits.localModelMaxRequestBytes) {
      throw new ProbeFailure('LOCAL_MODEL_FAILED');
    }
    const responseText = await postLocal(port, '/v1/chat/completions', body,
      localVoiceEngineLimits.localModelMaxResponseBytes, 'LOCAL_MODEL_FAILED', signal, timeoutMs);
    const { message, finish_reason: finishReason } = chatResult.parse(JSON.parse(responseText)).choices[0];
    return { text: message.content, truncated: finishReason === 'length' };
  } catch {
    throw new ProbeFailure('LOCAL_MODEL_FAILED');
  }
}

export function generateLocalIntent(port: number, messages: readonly ChatTurn[], signal: AbortSignal, canSelectSlot: boolean) {
  return generateReply(port, messages, signal, localVoiceEngineLimits.httpTimeoutMs,
    localVoiceEngineLimits.localIntentMaxTokens,
    canSelectSlot ? localIntentResponseFormat : localIntentBeforeOffersResponseFormat);
}

const promptText: Record<ContactPrompt, string> = {
  CONFIRM_CALLER_ID: 'Czy możemy oddzwonić na numer, z którego dzwonisz? Powiedz tak lub nie.',
  ENTER_CONTACT: 'Wpisz numer telefonu na klawiaturze. Polski numer ma dziewięć cyfr. Numer zagraniczny zacznij od dwóch zer. Zakończ krzyżykiem. Gwiazdka kasuje wpisany numer.',
  INVALID_CONTACT: 'Ten numer jest nieprawidłowy. Wpisz go ponownie i zakończ krzyżykiem.',
};

export async function makeLocalContactSpeech(config: {
  whisperSmallPort: number;
  piperBinary: string;
  piperModel: string;
}): Promise<Pick<ContactDialogueDependencies, 'recognize' | 'synthesize'> & {
  synthesizeReply: (text: string, signal: AbortSignal) => Promise<Buffer>;
  synthesizeGoodbye: (signal: AbortSignal) => Promise<Buffer>;
}> {
  if (process.env.NODE_ENV !== 'test' && process.env.NODE_ENV !== 'development') {
    throw new ProbeFailure('BAD_CONFIGURATION');
  }
  if (!isValidPort(config.whisperSmallPort)) throw new ProbeFailure('BAD_CONFIGURATION');
  const speak = await makePiper(config.piperBinary, config.piperModel);
  return {
    recognize: (audio, signal, purpose) => (purpose === 'NAME' ? requestTranscript : transcribe)(
      config.whisperSmallPort, audio, undefined, signal),
    synthesize: (prompt, signal) => speak(promptText[prompt], signal),
    synthesizeReply: (text, signal) => speak(text, signal),
    synthesizeGoodbye: (signal) => speak(twilioGoodbyeText, signal),
  };
}

async function postLocal(
  port: number,
  path: '/inference' | '/v1/chat/completions',
  body: FormData | string,
  responseLimit: number,
  failureCode: 'WHISPER_FAILED' | 'LOCAL_MODEL_FAILED',
  signal?: AbortSignal,
  timeoutMs: number = localVoiceEngineLimits.httpTimeoutMs,
): Promise<string> {
  if (!isValidPort(port) || !Number.isInteger(timeoutMs) || timeoutMs < 1
    || timeoutMs > localVoiceEngineLimits.httpTimeoutMs || signal?.aborted) {
    throw new ProbeFailure(failureCode);
  }
  if (typeof body === 'string' && Buffer.byteLength(body, 'utf8') > localVoiceEngineLimits.localModelMaxRequestBytes) {
    throw new ProbeFailure(failureCode);
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    body,
    ...(typeof body === 'string' ? { headers: { 'Content-Type': 'application/json' } } : {}),
    redirect: 'error',
    signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ProbeFailure(failureCode);
  }
  return readBoundedResponse(response, responseLimit, failureCode);
}

async function readBoundedResponse(
  response: Response,
  limit: number,
  failureCode: 'WHISPER_FAILED' | 'LOCAL_MODEL_FAILED',
): Promise<string> {
  const declaredLength = response.headers.get('content-length');
  if (declaredLength !== null && /^\d+$/.test(declaredLength) && Number(declaredLength) > limit) {
    await response.body?.cancel();
    throw new ProbeFailure(failureCode);
  }
  if (response.body === null) throw new ProbeFailure(failureCode);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      const chunk = Buffer.from(item.value);
      if (chunk.length > limit - size) {
        chunk.fill(0);
        await reader.cancel();
        throw new ProbeFailure(failureCode);
      }
      size += chunk.length;
      chunks.push(chunk);
    }
    if (size === 0) throw new ProbeFailure(failureCode);
    const bytes = Buffer.concat(chunks, size);
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new ProbeFailure(failureCode); }
    finally { bytes.fill(0); }
  } catch {
    throw new ProbeFailure(failureCode);
  } finally {
    for (const chunk of chunks) chunk.fill(0);
    reader.releaseLock();
  }
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}
