import { z } from 'zod';
import type { CallLifecycleObservation, CallLifecyclePort } from '../modules/calls/application/reconcile-call-lifecycle.js';
import type { CallLifecycleBinding } from '../modules/calls/domain/lifecycle.js';

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
export const mockProviderCallRef = z.string().regex(new RegExp(`^mock-call-${uuid}$`));
export const mockProviderAiRef = z.string().regex(new RegExp(`^mock-ai-${uuid}$`));
export const mockCallBinding = z.strictObject({
  profileRef: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  callRef: mockProviderCallRef,
  aiRef: mockProviderAiRef,
});

const instant = z.int().nonnegative().max(253_402_300_799_999);
const duration = z.number().nonnegative().max(60 * 2_147_483_647);
export const mockCallMetadata = z.union([
  z.strictObject({ state: z.enum(['ACTIVE', 'UNKNOWN']) }),
  z.strictObject({ state: z.literal('ENDED'), presence: z.enum(['UNKNOWN', 'NOT_CONNECTED']),
    endedAt: instant.nullable(), incomingSeconds: duration.optional() }),
  z.strictObject({ state: z.literal('ENDED'), presence: z.literal('CONNECTED'), startedAt: instant,
    endedAt: instant.nullable(), aiSeconds: duration.nullable(), incomingSeconds: duration.optional() })
    .refine(({ startedAt, endedAt }) => endedAt === null || endedAt >= startedAt),
]);

export type MockCallMetadata = z.infer<typeof mockCallMetadata>;

/** Local fixture protocol. The incoming duration can appear in the fixture
 * metadata but never crosses the port or substitutes for missing AI seconds. */
export class HttpMockCallLifecyclePort implements CallLifecyclePort {
  constructor(private readonly baseUrl: string) {}

  async inspect(binding: CallLifecycleBinding): Promise<CallLifecycleObservation> {
    const target = mockCallBinding.safeParse(binding);
    if (!target.success) return { state: 'UNKNOWN' };
    try {
      const response = await fetch(`${this.baseUrl}/calls/inspect`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5_000),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(target.data),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return { state: 'UNKNOWN' };
      }
      const parsed = mockCallMetadata.safeParse(await response.json());
      if (!parsed.success) return { state: 'UNKNOWN' };
      const metadata = parsed.data;
      if (metadata.state !== 'ENDED') return { state: metadata.state };
      const endedAt = metadata.endedAt === null ? null : new Date(metadata.endedAt);
      if (metadata.presence !== 'CONNECTED') return { state: 'ENDED', presence: metadata.presence, endedAt };
      return { state: 'ENDED', presence: 'CONNECTED', endedAt,
        startedAt: new Date(metadata.startedAt), aiSeconds: metadata.aiSeconds };
    } catch { return { state: 'UNKNOWN' }; }
  }
}
