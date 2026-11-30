import { timingSafeEqual } from 'node:crypto';
import { assertLocalRuntime } from '../config.js';
import type { RuntimeConfig } from '../config.js';
import type { CallContextResolution, CallContextResolver, TransportCredentials } from '../modules/calls/domain/call-context.js';

const tokenPattern = /^[0-9a-f]{64}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Local-mock-only CallContextResolver. Production composition must use a
 * verified transport adapter (V-02), never this test transport; `X-Test-Call-Id`
 * and a mock Bearer are rejected in production. Never trusts JSON fields; the
 * trusted tenant/call binding comes from server-side `lookup`, not the caller. */
export class LocalMockCallContextResolver implements CallContextResolver {
  constructor(
    config: RuntimeConfig,
    private readonly mockToken: string,
    private readonly lookup: (callId: string) => Promise<{ tenantId: string; callId: string; binding: string } | null>,
  ) { assertLocalRuntime(config.environment, config.providerMode); }

  async resolve(transport: TransportCredentials): Promise<CallContextResolution> {
    const auth = transport.authorization;
    if (auth === null) return { status: 'UNAUTHORIZED' };
    const match = /^Bearer ([0-9a-f]{64})$/.exec(auth);
    if (match === null || !tokenPattern.test(this.mockToken)) return { status: 'UNAUTHORIZED' };
    const provided = Buffer.from(match[1]!, 'hex'); const expected = Buffer.from(this.mockToken, 'hex');
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return { status: 'FORBIDDEN' };
    const callId = transport.testCallId;
    if (callId === null || !uuidPattern.test(callId)) return { status: 'FORBIDDEN' };
    try {
      const found = await this.lookup(callId);
      if (found === null) return { status: 'CALL_CONTEXT_EXPIRED' };
      return { status: 'RESOLVED', context: { tenantId: found.tenantId, callId: found.callId, binding: found.binding } };
    } catch { return { status: 'DEPENDENCY_UNAVAILABLE' }; }
  }
}
