import type { EncryptionPermit } from '../../audit/application/ports.js';
import type { ApplyAiFacts, TrustedCallIdentity } from './apply-ai-facts.js';

interface UnboundCall extends TrustedCallIdentity {
  readonly parentSid: string;
  readonly endUnconfirmed: boolean;
}

interface ChildDirectory {
  findDialedChild(parentSid: string): Promise<{ sid: string; createdAt: Date } | null>;
}

interface PendingVoiceBindings {
  unbound(after: string | null): Promise<readonly UnboundCall[]>;
  bindProgress(parentSid: string, childSid: string, eventAt: Date): Promise<TrustedCallIdentity | null>;
}

/** Recovery can fill a missing child binding only from positive provider evidence. */
export class RecoverUnboundVoice {
  private cursor: string | null = null;

  constructor(private readonly bindings: PendingVoiceBindings, private readonly provider: ChildDirectory,
    private readonly apply: ApplyAiFacts, private readonly reserve: () => Promise<EncryptionPermit>) {}

  async runOnce(): Promise<void> {
    const calls = await this.bindings.unbound(this.cursor);
    for (const { callId, tenantId, parentSid, endUnconfirmed } of calls) {
      try {
        const child = await this.provider.findDialedChild(parentSid);
        const bound = child !== null && await this.bindings.bindProgress(parentSid, child.sid, child.createdAt);
        if (!bound && endUnconfirmed) {
          await this.apply.execute({ tenantId, callId }, { type: 'END_UNCONFIRMED' }, await this.reserve());
        }
      } finally { this.cursor = callId; }
    }
    // Wrap after an empty page so a stuck older call never starves newer calls.
    if (calls.length === 0) this.cursor = null;
  }
}
