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
  | 'INVALID_INTENT' | 'INCOMPLETE_REQUEST' | 'SECURITY_VIOLATION' | 'MODEL_UNAVAILABLE' | 'BUSY' | 'CLOSED';

export const localVoiceIntentHistoryLimits = Object.freeze({ maxEntries: 12, maxBytes: 16 * 1024 });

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
  let historyBytes = 0;
  let clarifications = 0;
  let repairUsed = false;
  let inFlight = false;
  let closed = false;
  let terminal = false;
  let fallbackCandidate: CallLocalRelayPayload | undefined;

  function dropOldestHistoryEntry() {
    const removed = history.shift();
    if (removed !== undefined) historyBytes -= Buffer.byteLength(removed.content, 'utf8');
  }

  function appendHistory(entry: ChatTurn) {
    const entryBytes = Buffer.byteLength(entry.content, 'utf8');
    if (entryBytes > localVoiceIntentHistoryLimits.maxBytes) return;
    while (history.length >= localVoiceIntentHistoryLimits.maxEntries
      || historyBytes + entryBytes > localVoiceIntentHistoryLimits.maxBytes) dropOldestHistoryEntry();
    history.push(entry);
    historyBytes += entryBytes;
  }

  function requestMessages(instruction: string, transcript: string): ChatTurn[] | null {
    const current: ChatTurn = { role: 'user', content: instruction + '\nCaller input: ' + transcript };
    const currentBytes = Buffer.byteLength(current.content, 'utf8');
    if (currentBytes > localVoiceIntentHistoryLimits.maxBytes) return null;
    while (history.length > localVoiceIntentHistoryLimits.maxEntries
      || historyBytes + currentBytes > localVoiceIntentHistoryLimits.maxBytes) dropOldestHistoryEntry();
    return [...history, current];
  }

  async function request(transcript: string, extraInstruction?: string): Promise<LocalIntentTurnStatus> {
    if (closed || input.signal.aborted) return 'CLOSED';
    if (inFlight) return 'BUSY';
    inFlight = true;
    try {
      let instruction = extraInstruction ?? protocolInstruction;
      let awaitingClarification = false;
      for (let turn = 0; turn < 2; turn++) {
        const messages = requestMessages(instruction, transcript);
        if (messages === null) return fail();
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
        if (parsed.status === 'INCOMPLETE_REQUEST') {
          fallbackCandidate = undefined;
          appendHistory({ role: 'assistant', content: JSON.stringify(parsed) });
          awaitingClarification = true;
          continue;
        }
        // A second model reply to the same caller utterance is not new intake.
        // It may ask for the missing data but cannot supply it and dispatch.
        if (awaitingClarification && (parsed.status !== 'VALID'
          || (parsed.intent.kind !== 'CLARIFY_D078' && parsed.intent.kind !== 'END_CALL'))) return 'INCOMPLETE_REQUEST';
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
          appendHistory({ role: 'assistant', content: JSON.stringify(intent) });
          await input.onClarify(intent.reply);
          return 'CLARIFIED';
        case 'CHECK_AVAILABILITY': {
          const available = await input.actions.availability({ service_id: intent.serviceId,
            range_start: intent.rangeStart, range_end: intent.rangeEnd, ...(intent.limit === undefined ? {} : { limit: intent.limit }) });
          appendHistory({ role: 'assistant', content: JSON.stringify(available) });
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
      return awaitingClarification ? 'INCOMPLETE_REQUEST' : fail();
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
      historyBytes = 0;
      input.actions.close();
    },
    get clarificationCount() { return clarifications; },
    get repairUsed() { return repairUsed; },
    get historyEntryCount() { return history.length; },
    get historyByteCount() { return historyBytes; },
  };
}
