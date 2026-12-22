import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { decodeMuLaw, encodeMuLaw, phoneAudioRms } from './mu-law.js';

export { decodeMuLaw, encodeMuLaw };

export const localVoiceAudioLimits = Object.freeze({
  maxPcmBytes: 2 * 1024 * 1024,
  maxPhoneAudioBytes: 20 * 8_000,
});

export type LocalVoiceAudioErrorCode =
  | 'INVALID_PCM_AUDIO'
  | 'INVALID_PHONE_AUDIO'
  | 'INVALID_FIXTURE_MARK'
  | 'SILENT_FIXTURE'
  | 'SILENT_RESPONSE'
  | 'NO_SPEECH_ENDPOINT';

export class LocalVoiceAudioError extends Error {
  constructor(readonly code: LocalVoiceAudioErrorCode) {
    super(code);
    this.name = 'LocalVoiceAudioError';
  }
}

const frameSamples = 160; // 20 ms at 8 kHz.
const silenceFramesToEnd = 20;
const speechFramesToStart = 3;
const speechRms = 250;
const phoneSilence = 0xff;

export function pcmToPhoneAudio(pcm: Buffer, sampleRate: number): Buffer {
  if (!Buffer.isBuffer(pcm) || pcm.length === 0 || pcm.length > localVoiceAudioLimits.maxPcmBytes
    || !Number.isInteger(sampleRate) || sampleRate < 8_000 || sampleRate > 48_000 || pcm.length % 2 !== 0) {
    throw new LocalVoiceAudioError('INVALID_PCM_AUDIO');
  }
  const ratio = sampleRate / 8_000;
  const phoneLength = Math.floor(pcm.length / 2 / ratio);
  if (phoneLength === 0 || phoneLength > localVoiceAudioLimits.maxPhoneAudioBytes) {
    throw new LocalVoiceAudioError('INVALID_PCM_AUDIO');
  }
  const phone = Buffer.alloc(phoneLength);
  for (let index = 0; index < phone.length; index++) {
    const start = Math.floor(index * ratio);
    const end = Math.floor((index + 1) * ratio);
    let sum = 0;
    for (let sample = start; sample < end; sample++) sum += pcm.readInt16LE(sample * 2);
    phone[index] = encodeMuLaw(Math.round(sum / (end - start)));
  }
  return phone;
}

export function phoneAudioToWav(phone: Buffer): Buffer {
  if (!Buffer.isBuffer(phone) || phone.length === 0 || phone.length > localVoiceAudioLimits.maxPhoneAudioBytes) {
    throw new LocalVoiceAudioError('INVALID_PHONE_AUDIO');
  }
  const bytes = phone.length * 4;
  const wav = Buffer.alloc(44 + bytes);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + bytes, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16_000, 24);
  wav.writeUInt32LE(32_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(bytes, 40);

  for (let index = 0; index < phone.length; index++) {
    const current = decodeMuLaw(phone.readUInt8(index));
    const next = index + 1 < phone.length ? decodeMuLaw(phone.readUInt8(index + 1)) : current;
    wav.writeInt16LE(current, 44 + index * 4);
    wav.writeInt16LE(Math.round((current + next) / 2), 46 + index * 4);
  }
  return wav;
}

// Probe helpers use only synthetic, in-memory phone audio.
export function markSyntheticSpeechEnd(phone: Buffer): number {
  if (!Buffer.isBuffer(phone) || phone.length === 0 || phone.length > localVoiceAudioLimits.maxPhoneAudioBytes) {
    throw new LocalVoiceAudioError('INVALID_PHONE_AUDIO');
  }
  for (let end = phone.length; end > 0; end -= frameSamples) {
    const frame = phone.subarray(Math.max(0, end - frameSamples), end);
    if (phoneAudioRms(frame) >= 55) return end;
  }
  throw new LocalVoiceAudioError('SILENT_FIXTURE');
}

export type DetectedUtterance = {
  phone: Buffer;
  referenceEndAt: number;
  detectedAt: number;
};

export async function replaySyntheticPhoneAudio(
  phone: Buffer,
  referenceEnd: number,
  timing: { now(): number; sleep(ms: number): Promise<void> } = { now: () => performance.now(), sleep },
): Promise<DetectedUtterance> {
  if (!Buffer.isBuffer(phone) || !Number.isSafeInteger(referenceEnd) || referenceEnd < 1
    || referenceEnd > phone.length || phone.length > localVoiceAudioLimits.maxPhoneAudioBytes) {
    throw new LocalVoiceAudioError('INVALID_FIXTURE_MARK');
  }
  const padded = Buffer.alloc(phone.length + frameSamples * (silenceFramesToEnd + 1), phoneSilence);
  phone.copy(padded);
  const startedAt = timing.now();
  const referenceEndAt = startedAt + referenceEnd / 8;
  let voiced = 0;
  let quiet = 0;
  let speechDetected = false;
  for (let offset = 0; offset + frameSamples <= padded.length; offset += frameSamples) {
    const end = offset + frameSamples;
    const remaining = startedAt + end / 8 - timing.now();
    if (remaining > 0) await timing.sleep(Math.ceil(remaining));
    if (phoneAudioRms(padded.subarray(offset, end)) >= speechRms) {
      voiced++;
      quiet = 0;
      if (voiced >= speechFramesToStart) speechDetected = true;
    } else {
      voiced = 0;
      if (speechDetected) quiet++;
    }
    if (quiet === silenceFramesToEnd) {
      return { phone: padded.subarray(0, end), referenceEndAt, detectedAt: timing.now() };
    }
  }
  throw new LocalVoiceAudioError('NO_SPEECH_ENDPOINT');
}

export function firstAudibleSample(phone: Buffer): number {
  if (!Buffer.isBuffer(phone) || phone.length === 0 || phone.length > localVoiceAudioLimits.maxPhoneAudioBytes) {
    throw new LocalVoiceAudioError('INVALID_PHONE_AUDIO');
  }
  for (let offset = 0; offset < phone.length; offset += frameSamples) {
    if (phoneAudioRms(phone.subarray(offset, offset + frameSamples)) >= speechRms) return offset;
  }
  throw new LocalVoiceAudioError('SILENT_RESPONSE');
}
