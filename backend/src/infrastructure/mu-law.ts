const muLawBias = 132;

export function decodeMuLaw(byte: number): number {
  const value = ~byte & 0xff;
  const magnitude = (((value & 15) << 3) + muLawBias) << ((value >> 4) & 7);
  return value & 128 ? muLawBias - magnitude : magnitude - muLawBias;
}

export function encodeMuLaw(sample: number): number {
  const magnitude = Math.min(Math.abs(sample), 32635) + muLawBias;
  const exponent = 24 - Math.clz32(magnitude);
  const mantissa = (magnitude >> (exponent + 3)) & 15;
  return ~((sample < 0 ? 128 : 0) | (exponent << 4) | mantissa) & 0xff;
}

export function phoneAudioRms(frame: Buffer): number {
  let sum = 0;
  for (const byte of frame) sum += decodeMuLaw(byte) ** 2;
  return Math.sqrt(sum / frame.length);
}
