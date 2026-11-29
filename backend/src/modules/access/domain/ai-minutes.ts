/** Only authoritative final AI seconds, never receipt time/full phone duration. */
export function aiMinutes(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds < 0 || Math.ceil(seconds / 60) > 2_147_483_647) {
    throw new Error('AI_DURATION_INVALID');
  }
  // A positive subnormal must not become known zero when division underflows.
  return seconds === 0 ? 0 : Math.max(1, Math.ceil(seconds / 60));
}
