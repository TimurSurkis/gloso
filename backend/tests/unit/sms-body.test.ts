import { describe, expect, it } from 'vitest';
import { checkSmsBody } from '../../src/modules/relay/domain/sms-body.js';

describe('shared SMS budget and segment estimate', () => {
  it.each([
    ['A'.repeat(160), 'GSM-7', 1],
    ['A'.repeat(161), 'GSM-7', 2],
    ['A'.repeat(306), 'GSM-7', 2],
    ['A'.repeat(307), 'GSM-7', 3],
    ['€'.repeat(80), 'GSM-7', 1],
    ['€'.repeat(153), 'GSM-7', 3], // each multipart segment fits only 76 complete escapes
    ['Ł' + 'a'.repeat(69), 'UCS-2', 1],
    ['Ł' + 'a'.repeat(70), 'UCS-2', 2],
    ['😀'.repeat(35), 'UCS-2', 1],
    ['😀'.repeat(67), 'UCS-2', 3], // each multipart segment fits only 33 complete pairs
    ['Zażółć gęślą jaźń', 'UCS-2', 1],
    ['e\u0301', 'UCS-2', 1],
  ])('estimates correctly and preserves the exact text %#', (body, encoding, estimatedSegments) => {
    expect(checkSmsBody(body)).toEqual({ status: 'RENDERED', body, encoding, estimatedSegments });
  });

  it('enforces the complete Body budget independently of the segment estimate', () => {
    expect(checkSmsBody('A'.repeat(1600))).toMatchObject({ status: 'RENDERED' });
    expect(checkSmsBody('A'.repeat(1601))).toEqual({ status: 'TOO_LONG' });
    expect(checkSmsBody('😀'.repeat(800))).toMatchObject({ status: 'RENDERED' });
    expect(checkSmsBody('😀'.repeat(800) + 'a')).toEqual({ status: 'TOO_LONG' });
    expect(() => checkSmsBody('a\uD800')).toThrow('SMS_BODY_INVALID');
  });
});
