import { describe, expect, it } from 'vitest';
import { decodeMuLaw, encodeMuLaw, firstAudibleSample, markSyntheticSpeechEnd, pcmToPhoneAudio,
  phoneAudioToWav, replaySyntheticPhoneAudio } from '../../scripts/local-voice-audio.js';

describe('local voice phone audio', () => {
  it('uses G.711 μ-law silence and signed endpoint values', () => {
    expect(encodeMuLaw(0)).toBe(0xff);
    expect(encodeMuLaw(32767)).toBe(0x80);
    expect(encodeMuLaw(-32768)).toBe(0x00);
    expect(decodeMuLaw(0x7f)).toBe(0);
    expect(decodeMuLaw(0x80)).toBe(32124);
    expect(decodeMuLaw(0x00)).toBe(-32124);
  });

  it('converts 16 kHz PCM to phone audio and emits mono 16 kHz WAV for recognition', () => {
    const pcm = Buffer.alloc(8);
    pcm.writeInt16LE(1000, 0);
    pcm.writeInt16LE(2000, 2);
    const phone = pcmToPhoneAudio(pcm, 16000);
    expect(phone).toEqual(Buffer.from([encodeMuLaw(1500), 0xff]));

    const wav = phoneAudioToWav(phone);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt32LE(40)).toBe(8);
    expect(wav.readInt16LE(44)).toBe(decodeMuLaw(phone[0]!));
    expect(wav.readInt16LE(46)).toBe(decodeMuLaw(phone[0]!) / 2);
    expect(wav.readInt16LE(48)).toBe(0);
  });

  it('requires speech followed by 400 ms of quiet and excludes initial playback silence', async () => {
    const leading = Buffer.alloc(320, 0xff);
    const spoken = Buffer.alloc(1600, encodeMuLaw(1000));
    const fixture = Buffer.concat([leading, spoken]);
    let elapsed = 0;
    const result = await replaySyntheticPhoneAudio(fixture, markSyntheticSpeechEnd(fixture), {
      now: () => elapsed,
      sleep: async (ms) => { elapsed += ms; },
    });

    expect(firstAudibleSample(fixture)).toBe(320);
    expect(result.referenceEndAt).toBe(240);
    expect(result.detectedAt).toBe(640);
    expect(result.phone).toHaveLength(1920 + 3200);
    expect(() => markSyntheticSpeechEnd(leading)).toThrow('SILENT_FIXTURE');
    expect(() => firstAudibleSample(leading)).toThrow('SILENT_RESPONSE');
  });
});
