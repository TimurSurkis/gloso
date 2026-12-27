import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPiperSynthesizer, generateLocalIntent, generateReply, localVoiceEngineLimits, ProbeFailure, runPiperProcess,
  transcribe } from '../../src/infrastructure/local-voice-engines.js';

const servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }));
});

async function withServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  work: (port: number) => Promise<void>,
) {
  const server = createServer(handler);
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('TEST_SERVER_UNAVAILABLE');
  await work(address.port);
}

describe('local voice engine adapters', () => {
  it('validates local Whisper endpoint input and maps malformed audio to a safe code', async () => {
    await expect(transcribe(0, Buffer.from([0xff]))).rejects.toMatchObject({ code: 'WHISPER_FAILED' });
    await expect(transcribe(65_536, Buffer.from([0xff]))).rejects.toMatchObject({ code: 'WHISPER_FAILED' });
    await expect(transcribe(1, Buffer.alloc(0))).rejects.toMatchObject({ code: 'WHISPER_FAILED' });
  });

  it('bounds Whisper responses and exposes only a fixed error code without trying another endpoint', async () => {
    let requests = 0;
    await withServer((_request, response) => {
      requests++;
      response.writeHead(502, { 'Content-Type': 'text/plain', 'Connection': 'close' });
      response.end('PII_SENTINEL transcript and raw payload');
    }, async (port) => {
      try {
        await transcribe(port, Buffer.from([0xff]));
        expect.unreachable();
      } catch (error: unknown) {
        expect(error).toBeInstanceOf(ProbeFailure);
        expect(String(error)).toBe('ProbeFailure: WHISPER_FAILED');
        expect(String(error)).not.toContain('PII_SENTINEL');
      }
    });
    expect(requests).toBe(1);
  });

  it('applies the explicit HTTP timeout and maps timeout/oversized response to fixed errors', async () => {
    await withServer((_request, response) => {
      setTimeout(() => response.end('{"text":"late transcript"}'), 250);
    }, async (port) => {
      try {
        await transcribe(port, Buffer.from([0xff]), undefined, undefined, 20);
        expect.unreachable();
      } catch (error: unknown) {
        expect(error).toBeInstanceOf(ProbeFailure);
        expect(String(error)).toBe('ProbeFailure: WHISPER_FAILED');
        expect(String(error)).not.toContain('late transcript');
      }
    });

    await withServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json',
        'Content-Length': String(localVoiceEngineLimits.whisperMaxResponseBytes + 32) });
      response.end(`{"text":"${'x'.repeat(localVoiceEngineLimits.whisperMaxResponseBytes)}"}`);
    }, async (port) => {
      await expect(transcribe(port, Buffer.from([0xff]))).rejects.toMatchObject({ code: 'WHISPER_FAILED' });
    });
    await withServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.write('x'.repeat(localVoiceEngineLimits.whisperMaxResponseBytes));
      response.end('x');
    }, async (port) => {
      await expect(transcribe(port, Buffer.from([0xff]))).rejects.toMatchObject({ code: 'WHISPER_FAILED' });
    });

    await withServer((_request, response) => {
      setTimeout(() => response.end('{"choices":[]}'), 250);
    }, async (port) => {
      await expect(generateReply(port, [{ role: 'user', content: 'synthetic input' }], undefined, 20))
        .rejects.toMatchObject({ code: 'LOCAL_MODEL_FAILED' });
    });

    await withServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json',
        'Content-Length': String(localVoiceEngineLimits.localModelMaxResponseBytes + 32) });
      response.end(`{"choices":[{"message":{"content":"${'x'.repeat(localVoiceEngineLimits.localModelMaxResponseBytes)}"},"finish_reason":"stop"}]}`);
    }, async (port) => {
      await expect(generateReply(port, [{ role: 'user', content: 'synthetic input' }]))
        .rejects.toMatchObject({ code: 'LOCAL_MODEL_FAILED' });
    });
  });

  it('bounds model requests/responses and does not fall back after a local model failure', async () => {
    let requests = 0;
    await withServer((_request, response) => {
      requests++;
      response.writeHead(503, { 'Content-Type': 'text/plain', 'Connection': 'close' });
      response.end('URL token=PII_SENTINEL');
    }, async (port) => {
      await expect(generateReply(port, [{ role: 'user', content: 'synthetic input' }]))
        .rejects.toMatchObject({ code: 'LOCAL_MODEL_FAILED' });
      await expect(generateReply(port, [{ role: 'user', content: 'x'.repeat(2_001) }]))
        .rejects.toMatchObject({ code: 'LOCAL_MODEL_FAILED' });
    });
    expect(requests).toBe(1);
  });

  it.each([false, true])('bounds structured output and only allows BOOK_SLOT when offered=%s', async (canSelectSlot) => {
    const bookingShape = expect.objectContaining({
      properties: expect.objectContaining({ kind: { type: 'string', const: 'BOOK_SLOT' } }),
      required: expect.arrayContaining(['version', 'kind', 'slotRef']),
      additionalProperties: false,
    });
    let captured: unknown;
    await withServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        captured = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end('{"choices":[{"message":{"content":"{\\"version\\":1,"},"finish_reason":"length"}]}');
      });
    }, async (port) => {
      const result = await generateLocalIntent(port, [{ role: 'user', content: 'synthetic intent request' }],
        new AbortController().signal, canSelectSlot);
      expect(result).toEqual({ text: '{\"version\":1,', truncated: true });
      expect(captured).toMatchObject({
        max_tokens: 512, temperature: 0, stream: false,
        response_format: { type: 'json_schema', json_schema: {
          name: 'LocalIntent', schema: { oneOf: canSelectSlot
            ? expect.arrayContaining([bookingShape]) : expect.not.arrayContaining([bookingShape]) },
        } },
      });
      await expect(generateReply(port, [{ role: 'user', content: 'synthetic' }], undefined, 1000, 513))
        .rejects.toMatchObject({ code: 'LOCAL_MODEL_FAILED' });
    });
  });

  it('synthesizes bounded phone audio and hides process errors while retaining per-call cancellation', async () => {
    const runner = vi.fn(async (_binary, _args, _input, _options) => Buffer.from([0xe0, 0x01, 0x20, 0x02]));
    const binary = resolve('fake-piper');
    const model = resolve('pl_PL.onnx');
    const synthesize = createPiperSynthesizer(binary, model, 16_000, runner);
    const controller = new AbortController();
    const clip = await synthesize('Synthetic prompt.', controller.signal);
    expect(clip.length).toBe(1);
    expect(runner).toHaveBeenCalledExactlyOnceWith(binary,
      ['--model', model, '--output-raw', '--sentence-silence', '0'],
      'Synthetic prompt.\n', expect.objectContaining({
        timeoutMs: localVoiceEngineLimits.piperTimeoutMs,
        maxOutputBytes: localVoiceEngineLimits.piperMaxOutputBytes,
        signal: controller.signal,
      }));
    clip.fill(0);

    const failing = vi.fn(async () => { throw new Error('stderr PII_SENTINEL'); });
    const safeSynthesize = createPiperSynthesizer(binary, model, 16_000, failing);
    try {
      await safeSynthesize('Synthetic prompt.');
      expect.unreachable();
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ProbeFailure);
      expect(String(error)).toBe('ProbeFailure: PIPER_FAILED');
      expect(String(error)).not.toContain('PII_SENTINEL');
    }
  });

  it('terminates a Piper child at its explicit timeout and returns only a safe code', async () => {
    const started = performance.now();
    await expect(runPiperProcess(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], '', {
      timeoutMs: 25, maxOutputBytes: localVoiceEngineLimits.piperMaxOutputBytes,
    })).rejects.toMatchObject({ code: 'PIPER_FAILED' });
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
