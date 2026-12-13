import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

const frameSamples = 160; // 20 ms at 8 kHz.
const silenceFramesToEnd = 20;
const speechFramesToStart = 3;
const speechRms = 250;
const muLawBias = 132;
const muLawClip = 32635;
const phoneSilence = 0xff;

export function decodeMuLaw(byte: number): number {
  const value = ~byte & 0xff;
  const magnitude = (((value & 15) << 3) + muLawBias) << ((value >> 4) & 7);
  return value & 128 ? muLawBias - magnitude : magnitude - muLawBias;
}

export function encodeMuLaw(sample: number): number {
  const magnitude = Math.min(Math.abs(sample), muLawClip) + muLawBias;
  const exponent = 24 - Math.clz32(magnitude);
  const mantissa = (magnitude >> (exponent + 3)) & 15;
  return ~((sample < 0 ? 128 : 0) | (exponent << 4) | mantissa) & 0xff;
}

export function pcmToPhoneAudio(pcm: Buffer, sampleRate: number): Buffer {
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || pcm.length % 2 !== 0) {
    throw new Error('INVALID_PCM_AUDIO');
  }
  const ratio = sampleRate / 8000;
  const phone = Buffer.alloc(Math.floor(pcm.length / 2 / ratio));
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
  const bytes = phone.length * 4;
  const wav = Buffer.alloc(44 + bytes);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + bytes, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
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

// The reference mark is derived before replay, independently of the endpoint detector.
export function markSyntheticSpeechEnd(phone: Buffer): number {
  for (let end = phone.length; end > 0; end -= frameSamples) {
    const frame = phone.subarray(Math.max(0, end - frameSamples), end);
    if (frameRms(frame) >= 55) return end;
  }
  throw new Error('SILENT_FIXTURE');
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
  if (referenceEnd < 1 || referenceEnd > phone.length || phone.length > 8000 * 20) {
    throw new Error('INVALID_FIXTURE_MARK');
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
    if (frameRms(padded.subarray(offset, end)) >= speechRms) {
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
  throw new Error('NO_SPEECH_ENDPOINT');
}

export function firstAudibleSample(phone: Buffer): number {
  for (let offset = 0; offset < phone.length; offset += frameSamples) {
    if (frameRms(phone.subarray(offset, offset + frameSamples)) >= speechRms) return offset;
  }
  throw new Error('SILENT_RESPONSE');
}

function frameRms(frame: Buffer): number {
  let sum = 0;
  for (const byte of frame) sum += decodeMuLaw(byte) ** 2;
  return Math.sqrt(sum / frame.length);
}
