import type { CallLocalAvailabilityResult, CallLocalBookingPayload, CallLocalRelayPayload,
  CallLocalVoiceActionPort, CallLocalVoiceActionResult } from './call-local-voice-action-port.js';
import { parseLocalIntentJson } from './local-voice-intent-schema.js';

interface ChatTurn { readonly role: 'user' | 'assistant'; readonly content: string }

export interface StructuredIntentReply {
  readonly text: string;
  readonly truncated?: boolean;
}
export type StructuredIntentRequest = (messages: readonly ChatTurn[], signal: AbortSignal, canSelectSlot: boolean) =>
  Promise<string | StructuredIntentReply>;
export type LocalIntentTurnStatus =
  | 'CLARIFIED' | 'AVAILABILITY_CHECKED' | 'BOOKED' | 'RELAYED' | 'ENDED'
  | 'CONFIRMATION_REQUIRED' | 'INVALID_INTENT' | 'INCOMPLETE_REQUEST'
  | 'SECURITY_VIOLATION' | 'MODEL_UNAVAILABLE' | 'BUSY' | 'CLOSED';

export const localVoiceIntentHistoryLimits = Object.freeze({ maxEntries: 12, maxBytes: 16 * 1024 });

const protocolInstruction = 'Return one JSON object using the supplied schema. '
  + 'If the caller asks to find dates, use CHECK_AVAILABILITY. Set serviceName to the complete service phrase from the caller, '
  + 'including all requested services if they ask for more than one, or null if no service was named. '
  + 'For example, "wymiana oleju jutro" has serviceName "wymiana oleju"; do not include the date in the name. '
  + 'For rangeStart and rangeEnd, write Warsaw wall-clock time as YYYY-MM-DDTHH:mm:ss, with no offset and no Z. '
  + 'When slots have been offered, choosing one by number or ordinal is a BOOK_SLOT request, not another search. '
  + 'For example, "drugi termin" means the second offered slot. Use its slotRef and the caller’s name, vehicle and problem. '
  + 'For missing required information, use CLARIFY_D078. Do not use placeholders such as N/A or invent missing fields.';
const repairInstruction = 'The last output was invalid. Return one valid LocalIntentSchema version 1 JSON object only. Do not add fields.';
const slotRepairInstruction = 'The slot reference was not offered in this call. Select one of the offered slotRef values or clarify.';
const clarificationInstruction = 'Gloso could not use the last intent. Ask about the missing fields with CLARIFY_D078, '
  + 'or honor a request to end the call. Wait for a new caller turn before proposing another action.';
const spokenSlotLimit = 3;
type OfferedSlot = Extract<CallLocalAvailabilityResult, { status: 'SLOTS_AVAILABLE' }>['slots'][number];

export function normalizePolishAnswer(text: string): string {
  return text.normalize('NFC').toLocaleLowerCase('pl').replace(/[.,!]+/g, ' ').trim().replace(/\s+/g, ' ');
}

export function isPolishYes(text: string): boolean {
  return ['tak', 'tak proszę', 'tak prosze'].includes(normalizePolishAnswer(text));
}

function statedService(name: string, transcript: string): boolean {
  const words = (value: string) => value.normalize('NFC').toLocaleLowerCase('pl').match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  const label = words(name);
  if (label.length === 0) return false;
  const spoken = words(transcript);
  const joinsServices = /^(i|oraz|plus|także|również)$/u;
  return spoken.some((_, index) => !joinsServices.test(spoken[index - 1] ?? '')
    && !joinsServices.test(spoken[index + label.length] ?? '')
    && label.every((word, offset) => spoken[index + offset] === word));
}

export function createLocalVoiceIntentDialogue(input: {
  readonly request: StructuredIntentRequest;
  readonly actions: CallLocalVoiceActionPort;
  readonly signal: AbortSignal;
  readonly onClarify: (reply: string) => Promise<void>;
  readonly onSlots: (slots: readonly OfferedSlot[]) => Promise<void>;
  readonly onConfirmSlot: (slot: OfferedSlot, played: () => void) => Promise<void>;
  readonly onEnd: (outcome: 'COMPLETED' | 'ABANDONED') => Promise<void>;
  readonly onAction: (result: CallLocalVoiceActionResult, slot?: OfferedSlot) => Promise<void>;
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
  let offered: readonly OfferedSlot[] = [];
  let confirmation: { slot: OfferedSlot; payload: CallLocalBookingPayload; played: boolean } | undefined;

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
    const slotOrder = offered.length === 0
      ? '\nNo slots have been offered. For a service and date request, use CHECK_AVAILABILITY, never BOOK_SLOT.'
      : '\nOffered slots in spoken order: '
      + offered.map((slot, index) => `${index + 1}. ${slot.slotRef}`).join('; ') + '.';
    const current: ChatTurn = { role: 'user', content: protocolInstruction + instruction + slotOrder
      + '\nCaller input: ' + transcript };
    const currentBytes = Buffer.byteLength(current.content, 'utf8');
    if (currentBytes > localVoiceIntentHistoryLimits.maxBytes) return null;
    while (history.length > localVoiceIntentHistoryLimits.maxEntries
      || historyBytes + currentBytes > localVoiceIntentHistoryLimits.maxBytes) dropOldestHistoryEntry();
    return [...history, current];
  }

  async function request(transcript: string): Promise<LocalIntentTurnStatus> {
    if (closed || input.signal.aborted) return 'CLOSED';
    if (inFlight) return 'BUSY';
    inFlight = true;
    try {
      const proposed = confirmation;
      confirmation = undefined;
      if (proposed && isPolishYes(transcript)) {
        if (!proposed.played) {
          confirmation = proposed;
          await input.onConfirmSlot(proposed.slot, () => { proposed.played = true; });
          return 'CONFIRMATION_REQUIRED';
        }
        terminal = true;
        const result = await input.actions.book(proposed.payload);
        await input.onAction(result, proposed.slot);
        return result.status === 'COMPLETED' ? 'BOOKED' : 'ENDED';
      }
      if (proposed && normalizePolishAnswer(transcript) === 'nie') {
        if (offered.length > 0) await input.onSlots(offered);
        return 'AVAILABILITY_CHECKED';
      }
      let instruction = '';
      let awaitingClarification = false;
      for (let turn = 0; turn < 2; turn++) {
        const messages = requestMessages(instruction, transcript);
        if (messages === null) return fail();
        const timeout = AbortSignal.timeout(input.requestTimeoutMs ?? 15_000);
        const signal = AbortSignal.any([input.signal, timeout]);
        let response: string | StructuredIntentReply;
        try { response = await input.request(messages, signal, offered.length > 0); }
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
          instruction = '\n' + clarificationInstruction;
          continue;
        }
        // A second model reply to the same caller utterance is not new intake.
        // It may ask for the missing data but cannot supply it and dispatch.
        if (awaitingClarification && (parsed.status !== 'VALID'
          || (parsed.intent.kind !== 'CLARIFY_D078' && parsed.intent.kind !== 'END_CALL'))) return 'INCOMPLETE_REQUEST';
        if (parsed.status === 'INVALID') {
          if (repairUsed) return fail();
          repairUsed = true;
          instruction = '\n' + repairInstruction;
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
          offered = [];
          fallbackCandidate = undefined;
          const query = { service_id: null,
            range_start: intent.rangeStart, range_end: intent.rangeEnd,
            limit: Math.min(intent.limit ?? spokenSlotLimit, spokenSlotLimit) };
          const available = intent.serviceName !== null && statedService(intent.serviceName, transcript)
            ? await input.actions.availability(query, intent.serviceName) : await input.actions.availability(query);
          if (closed || input.signal.aborted) return 'CLOSED';
          if (available.status === 'SLOTS_AVAILABLE') {
            offered = available.slots.filter((slot) => Number.isFinite(Date.parse(slot.startAt))).slice(0, spokenSlotLimit);
            appendHistory({ role: 'assistant', content: JSON.stringify({ ...available, slots: offered }) });
            if (offered.length > 0) await input.onSlots(offered);
          } else {
            appendHistory({ role: 'assistant', content: JSON.stringify(available) });
          }
          return 'AVAILABILITY_CHECKED';
        }
        case 'BOOK_SLOT': {
          const slot = offered.find((option) => option.slotRef === intent.slotRef);
          if (slot === undefined) {
            fallbackCandidate = { intent: 'NEW_REQUEST', preferred_time: { kind: 'ANY' },
              client_name: intent.clientName, vehicle: intent.vehicle, problem_description: intent.problemDescription };
            if (repairUsed) return fail();
            repairUsed = true;
            instruction = '\n' + slotRepairInstruction;
            continue;
          }
          fallbackCandidate = undefined;
          const candidate = { slot, played: false, payload: { slotRef: slot.slotRef, client_name: intent.clientName,
            vehicle: intent.vehicle, problem_description: intent.problemDescription } };
          confirmation = candidate;
          await input.onConfirmSlot(slot, () => { candidate.played = true; });
          return 'CONFIRMATION_REQUIRED';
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
        if (result.status === 'UNKNOWN' || result.status === 'NOT_COMPLETED') {
          terminal = true;
          await input.onAction(result);
          return 'ENDED';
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
      offered = [];
      confirmation = undefined;
      fallbackCandidate = undefined;
      input.actions.close();
    },
    get clarificationCount() { return clarifications; },
    get repairUsed() { return repairUsed; },
    get historyEntryCount() { return history.length; },
    get historyByteCount() { return historyBytes; },
  };
}
