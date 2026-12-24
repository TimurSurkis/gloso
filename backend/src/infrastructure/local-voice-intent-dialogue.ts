import type { CallLocalRelayPayload, CallLocalVoiceActionPort, CallLocalVoiceActionResult } from './call-local-voice-action-port.js';
import { parseLocalIntentJson } from './local-voice-intent-schema.js';

interface ChatTurn { readonly role: 'user' | 'assistant'; readonly content: string }

export interface StructuredIntentReply {
  readonly text: string;
  readonly truncated?: boolean;
}
export type StructuredIntentRequest = (messages: readonly ChatTurn[], signal: AbortSignal) =>
  Promise<string | StructuredIntentReply>;
export type LocalIntentTurnStatus =
  | 'CLARIFIED' | 'AVAILABILITY_CHECKED' | 'BOOKED' | 'RELAYED' | 'ENDED'
  | 'INVALID_INTENT' | 'SECURITY_VIOLATION' | 'MODEL_UNAVAILABLE' | 'BUSY' | 'CLOSED';

const protocolInstruction = 'Return exactly one JSON object matching LocalIntentSchema version 1. No markdown or extra text.';
const repairInstruction = 'The last output was invalid. Return one valid LocalIntentSchema version 1 JSON object only. Do not add fields.';
const slotRepairInstruction = 'The slot reference was not offered in this call. Select one of the offered slotRef values or clarify.';

export function createLocalVoiceIntentDialogue(input: {
  readonly request: StructuredIntentRequest;
  readonly actions: CallLocalVoiceActionPort;
  readonly signal: AbortSignal;
  readonly onClarify: (reply: string) => Promise<void>;
  readonly onEnd: (outcome: 'COMPLETED' | 'ABANDONED') => Promise<void>;
  readonly onAction: (result: CallLocalVoiceActionResult) => Promise<void>;
  readonly onFailure: () => Promise<void>;
  readonly onSecurityViolation: () => void;
  readonly requestTimeoutMs?: number;
}) {
  const history: ChatTurn[] = [];
  let clarifications = 0;
  let repairUsed = false;
  let inFlight = false;
  let closed = false;
  let terminal = false;
  let fallbackCandidate: CallLocalRelayPayload | undefined;

  async function request(transcript: string, extraInstruction?: string): Promise<LocalIntentTurnStatus> {
    if (closed || input.signal.aborted) return 'CLOSED';
    if (inFlight) return 'BUSY';
    inFlight = true;
    try {
      let instruction = extraInstruction ?? protocolInstruction;
      for (let turn = 0; turn < 2; turn++) {
        const messages: ChatTurn[] = [...history, { role: 'user', content: instruction + '\nCaller input: ' + transcript }];
        const timeout = AbortSignal.timeout(input.requestTimeoutMs ?? 5_000);
        const signal = AbortSignal.any([input.signal, timeout]);
        let response: string | StructuredIntentReply;
        try { response = await input.request(messages, signal); }
        catch { return fail(); }
        if (signal.aborted) return fail();
        const text = typeof response === 'string' ? response : response.text;
        const parsed = typeof response !== 'string' && response.truncated === true
          ? { status: 'INVALID' as const } : parseLocalIntentJson(text);
        if (parsed.status === 'INJECTION') {
          closed = true;
          input.actions.close();
          input.onSecurityViolation();
          return 'SECURITY_VIOLATION';
        }
        if (parsed.status === 'INVALID') {
          if (repairUsed) return fail();
          repairUsed = true;
          instruction = repairInstruction;
          continue;
        }
        if (parsed.status !== 'VALID') return fail();
        const intent = parsed.intent;
        switch (intent.kind) {
        case 'CLARIFY_D078':
          if (clarifications >= 2) return fail();
          clarifications++;
          history.push({ role: 'assistant', content: JSON.stringify(intent) });
          await input.onClarify(intent.reply);
          return 'CLARIFIED';
        case 'CHECK_AVAILABILITY': {
          const available = await input.actions.availability({ service_id: intent.serviceId,
            range_start: intent.rangeStart, range_end: intent.rangeEnd, ...(intent.limit === undefined ? {} : { limit: intent.limit }) });
          history.push({ role: 'assistant', content: JSON.stringify(available) });
          return 'AVAILABILITY_CHECKED';
        }
        case 'BOOK_SLOT': {
          fallbackCandidate = { intent: 'NEW_REQUEST', preferred_time: { kind: 'ANY' },
            client_name: intent.clientName, vehicle: intent.vehicle, problem_description: intent.problemDescription };
          const result = await input.actions.book({ slotRef: intent.slotRef, client_name: intent.clientName,
            vehicle: intent.vehicle, problem_description: intent.problemDescription });
          if (result.status === 'INVALID_SLOT_REF') {
            if (repairUsed) return fail();
            repairUsed = true;
            instruction = slotRepairInstruction;
            continue;
          }
          fallbackCandidate = undefined;
          terminal = true;
          await input.onAction(result);
          return result.status === 'COMPLETED' ? 'BOOKED' : 'ENDED';
        }
        case 'RELAY_REQUEST': {
          const result = await input.actions.relay({ intent: intent.intent, preferred_time: intent.preferredTime,
            client_name: intent.clientName, vehicle: intent.vehicle, problem_description: intent.problemDescription });
          terminal = true;
          await input.onAction(result);
          return result.status === 'COMPLETED' ? 'RELAYED' : 'ENDED';
        }
        case 'END_CALL':
          terminal = true;
          await input.onEnd(intent.outcome);
          return 'ENDED';
        }
      }
      return fail();
    } finally {
      inFlight = false;
    }
  }

  async function fail(): Promise<LocalIntentTurnStatus> {
    if (fallbackCandidate !== undefined) {
      const candidate = fallbackCandidate;
      fallbackCandidate = undefined;
      try {
        const result = await input.actions.fallbackRelay(candidate);
        if (result.status === 'COMPLETED') {
          terminal = true;
          await input.onAction(result);
          return 'RELAYED';
        }
      } catch { /* A fallback failure is handled by the safe goodbye path below. */ }
    }
    terminal = true;
    await input.onFailure();
    return 'MODEL_UNAVAILABLE';
  }

  return {
    submit: (transcript: string) => {
      if (closed || terminal || input.signal.aborted) return Promise.resolve('CLOSED' as const);
      return request(transcript);
    },
    close() {
      if (closed) return;
      closed = true;
      history.length = 0;
      input.actions.close();
    },
    get clarificationCount() { return clarifications; },
    get repairUsed() { return repairUsed; },
  };
}
