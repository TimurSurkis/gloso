import { z } from 'zod';
import { isRelayAvailabilityReason } from './call-local-voice-action-port.js';
import { projectVoiceTurn, type VoiceTurnForMasking } from './local-voice-model-dialogue.js';
import { localIntentClarificationField } from './local-voice-intent-schema.js';

const incompleteField = z.enum([
  ...localIntentClarificationField.options, 'slotRef', 'preferredTime', 'preferredTime.text',
]);
const historyEntry = z.union([
  z.object({ version: z.literal(1), kind: z.literal('CLARIFY_D078'),
    missingFields: z.array(localIntentClarificationField).max(localIntentClarificationField.options.length) }),
  z.object({ status: z.literal('INCOMPLETE_REQUEST'), missing_fields: z.array(incompleteField).max(incompleteField.options.length) }),
  z.object({ status: z.literal('RELAY_REQUIRED'), reason: z.string().optional() })
    .transform(({ status, reason }) => reason !== undefined && isRelayAvailabilityReason(reason)
      ? { status, reason } : { status }),
  z.object({ status: z.enum(['SLOTS_AVAILABLE', 'NO_SLOTS', 'CALL_ALREADY_HANDLED', 'PENDING_VERIFICATION', 'UNKNOWN']) }),
]);

function projectHistory(entry: { readonly content: string }) {
  let value: unknown;
  try { value = JSON.parse(entry.content); }
  catch { return []; }
  const parsed = historyEntry.safeParse(value);
  return parsed.success ? [parsed.data] : [];
}

/** Project only data for the next turn. No audio, transport, or action capability. */
export function prepareCloudVoiceIntentTurn(
  turn: VoiceTurnForMasking,
  history: readonly { readonly content: string }[],
  activeSlotCount: number,
) {
  const projected = projectVoiceTurn(turn);
  if (projected.kind !== 'MASKED') return projected;

  return {
    kind: 'READY' as const,
    body: {
      version: 1 as const,
      callerInput: projected.text,
      // These match the spoken order, not a calendar ID or a booking reference.
      offeredSlots: [1, 2, 3].slice(0, activeSlotCount),
      history: history.flatMap(projectHistory),
    },
  };
}
