import { timingSafeEqual } from 'node:crypto';

/** Tokens must already be validated by readConfig. Never accept a body/query token. */
export function authenticateBearer(
  authorization: string | undefined,
  tokens: readonly string[],
): boolean {
  if (authorization === undefined || !/^Bearer [0-9a-f]{64}$/.test(authorization)) return false;
  const received = Buffer.from(authorization.slice(7), 'hex');
  let matches = 0;
  // Check every configured generation; no early exit on the matching token.
  for (const token of tokens) {
    if (!/^[0-9a-f]{64}$/.test(token)) continue;
    matches |= Number(timingSafeEqual(received, Buffer.from(token, 'hex')));
  }
  return matches !== 0;
}

export { authenticateBearer as authenticateAdmin };
