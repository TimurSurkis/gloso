import { DateTime } from 'luxon';
import { phoneAudioRms } from './mu-law.js';
import type { CallContext } from '../modules/calls/domain/call-context.js';
import { SCHEDULING_TIMEZONE } from '../modules/scheduling/domain/schedule.js';
import { TwilioContactInput } from './twilio-contact-input.js';
import { createCallLocalVoiceActionPort, type CallLocalVoiceActionPort, type CallLocalVoiceActionResult,
  type CallLocalVoiceActionUseCases, type CallLocalVoiceContext } from './call-local-voice-action-port.js';
import { createLocalVoiceIntentDialogue, isPolishYes, normalizePolishAnswer,
  type StructuredIntentRequest } from './local-voice-intent-dialogue.js';
import { twilioGoodbyeText } from './twilio-voice-api.js';
import {
  createLocalVoiceModelDialogue, type LocalVoiceKnownValues, type LocalVoiceModelRequest, type LocalVoiceTurnResult,
} from './local-voice-model-dialogue.js';

export type ContactPrompt = 'CONFIRM_CALLER_ID' | 'ENTER_CONTACT' | 'INVALID_CONTACT';

export interface ContactDialogueDependencies {
  /** Receives a complete μ-law utterance. A name answer may have no transcript. */
  readonly recognize: (audio: Buffer, signal: AbortSignal, purpose?: 'NAME') => Promise<string>;
  readonly synthesize: (prompt: ContactPrompt, signal: AbortSignal) => Promise<Buffer>;
  /**
   * Supplies already-confirmed fields, and optionally transfers a final μ-law
   * clip to the dialogue. Use the signal for local audio, not dispatched operations.
   */
  readonly onContactReady: (
    call: CallContext,
    submit: TwilioContactInput['submit'],
    audioSignal: AbortSignal,
    actions: CallLocalVoiceActionPort | undefined,
  ) => Promise<void | { goodbye: Buffer }>;
  readonly actionUseCases?: CallLocalVoiceActionUseCases;
  readonly synthesizeReply?: (text: string, signal: AbortSignal) => Promise<Buffer>;
  readonly synthesizeGoodbye?: (signal: AbortSignal) => Promise<Buffer>;
  readonly structuredModel?: { readonly request: StructuredIntentRequest };
  /** Optional local dialogue after contact selection. Values come from call-local, trusted state. */
  readonly localModel?: {
    readonly request: LocalVoiceModelRequest;
    readonly knownValues: (call: CallContext) => LocalVoiceKnownValues;
    readonly onTurnResult: (call: CallContext, result: LocalVoiceTurnResult['kind']) => void;
  };
}

const no = new Set(['nie', 'nie podam inny numer']);

function spokenSlot(startAt: string): string {
  const time = DateTime.fromISO(startAt, { zone: SCHEDULING_TIMEZONE, locale: 'pl-PL' });
  return time.toLocaleString({
    weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
    ...(time.getPossibleOffsets().length > 1 ? { timeZoneName: 'shortOffset' } : {}),
  });
}

function actionNotice(result: CallLocalVoiceActionResult, startAt?: string): string {
  switch (result.status) {
  case 'COMPLETED':
    if (result.result === 'RELAY_ACCEPTED_BY_PROVIDER') return 'Zgłoszenie przekazano. Wizyta nie jest potwierdzona.';
    return startAt === undefined ? 'Wizyta potwierdzona.' : `Wizyta potwierdzona: ${spokenSlot(startAt)}.`;
  case 'UNKNOWN':
    return 'Nie można teraz potwierdzić wyniku. Prosimy sprawdzić w warsztacie.';
  case 'NOT_COMPLETED':
    return result.action === 'BOOKING' ? 'Nie udało się zarezerwować wizyty.' : 'Nie udało się przekazać zgłoszenia.';
  default:
    return 'Nie można potwierdzić wyniku. Prosimy sprawdzić w warsztacie.';
  }
}
const contactAudioLimit = 3 * 8000;
const conversationAudioLimit = 10 * 8000;
const replyRms = 250;
const interruptionRms = 600;
const interruptionSamples = 1120; // 140 ms of consecutive loud audio at 8 kHz.
const shortAnswerQuietSamples = 3200; // 400 ms.
const intakeQuietSamples = 4800; // 600 ms to tolerate pauses within multi-field intake.
const nameReplyTimeoutMs = 5000;

export function startContactDialogue(input: {
  call: CallContext;
  streamSid: string;
  from: string | null;
  allowedCountries: readonly string[] | null;
  deps: ContactDialogueDependencies;
  abortController?: AbortController;
  trustedContext?: CallLocalVoiceContext;
  onReady?: () => void | Promise<void>;
  play: (audio: Buffer, mark: string) => void;
  clear: () => void;
  end: () => void;
  fail: () => void;
  reject?: () => void;
}) {
  const { call, deps } = input;
  const contact = new TwilioContactInput(input);
  const abort = input.abortController ?? new AbortController();
  const { localModel } = deps;
  const audio = Buffer.alloc(localModel || deps.structuredModel ? conversationAudioLimit : contactAudioLimit);
  let audioLength = 0;
  let quietSamples = 0;
  let voicedDuringPrompt = 0;
  let discardingUtterance = false;
  let conversation: ReturnType<typeof createLocalVoiceModelDialogue> | undefined;
  let intentConversation: ReturnType<typeof createLocalVoiceIntentDialogue> | undefined;
  let actions: CallLocalVoiceActionPort | undefined;
  let recognizing: Buffer | null = null;
  let promptId = 0;
  let pendingPrompt: { mark: string; abort: AbortController; playing: boolean; played?: (() => void) | undefined } | null = null;
  let goodbyeMark: string | null = null;
  let nameReplyTimer: ReturnType<typeof setTimeout> | undefined;
  let acceptingInput = false;

  function fail() {
    if (!abort.signal.aborted) input.fail();
  }

  function reportTurn(result: LocalVoiceTurnResult['kind']) {
    try { localModel?.onTurnResult(call, result); }
    catch { fail(); }
  }

  function resetAudio() {
    audio.fill(0);
    audioLength = 0;
    quietSamples = 0;
    voicedDuringPrompt = 0;
  }

  function cancelNameReplyTimer() {
    clearTimeout(nameReplyTimer);
    nameReplyTimer = undefined;
  }

  function stopPrompt() {
    cancelNameReplyTimer();
    const previous = pendingPrompt;
    pendingPrompt = null;
    voicedDuringPrompt = 0;
    previous?.abort.abort();
    if (previous?.playing && !abort.signal.aborted) input.clear();
  }

  async function prompt(kind: ContactPrompt) {
    stopPrompt();
    if (abort.signal.aborted) return;
    const next = { mark: String(++promptId), abort: new AbortController(), playing: false };
    pendingPrompt = next;
    try {
      const clip = await deps.synthesize(kind, next.abort.signal);
      try {
        if (pendingPrompt !== next) return;
        next.playing = true;
        input.play(clip, next.mark);
      } finally { clip.fill(0); }
    } catch (error) {
      if (!next.abort.signal.aborted) throw error;
    }
  }

  async function speakReply(text: string, played?: () => void) {
    if (!deps.synthesizeReply || abort.signal.aborted) return;
    stopPrompt();
    const clip = await deps.synthesizeReply(text, abort.signal);
    try {
      if (abort.signal.aborted) return;
      const next = { mark: String(++promptId), abort: new AbortController(), playing: true, played };
      pendingPrompt = next;
      input.play(clip, next.mark);
    } finally { clip.fill(0); }
  }

  async function ready() {
    stopPrompt();
    actions ??= input.trustedContext === undefined || deps.actionUseCases === undefined ? undefined
      : createCallLocalVoiceActionPort({ context: input.trustedContext,
        submitContact: contact.submit.bind(contact), useCases: deps.actionUseCases });
    const ending = await deps.onContactReady(call, contact.submit.bind(contact), abort.signal, actions);
    if (!ending) {
      if (deps.structuredModel && actions && !abort.signal.aborted) {
        intentConversation = createLocalVoiceIntentDialogue({
          request: deps.structuredModel.request, actions, signal: abort.signal,
          onClarify(text, field) {
            if (field !== 'clientName') return speakReply(text);
            return speakReply(text, () => {
              nameReplyTimer = setTimeout(() => {
                nameReplyTimer = undefined;
                void speakReply(text).catch(fail);
              }, nameReplyTimeoutMs);
            });
          },
          async onSlots(slots) {
            const options = slots.map((slot, index) => `${index + 1}. ${spokenSlot(slot.startAt)}.`);
            await speakReply(`Dostępne terminy. ${options.join(' ')} Który termin wybierasz?`);
          },
          async onConfirmSlot(slot, played, reviewedName) {
            const details = `Wybrany termin: ${spokenSlot(slot.startAt)}.`;
            await speakReply(`${details} ${reviewedName}. Czy potwierdzasz rezerwację?`, played);
          },
          async onUnknownService() {
            await speakReply('Nie znaleziono usługi w katalogu. Możesz poprosić o przekazanie zgłoszenia do warsztatu.');
          },
          async onConfirmRelay(played, reviewedName) {
            await speakReply(`${reviewedName}. Czy potwierdzasz przekazanie zgłoszenia do warsztatu? Wizyta nie zostanie zarezerwowana.`, played);
          },
          async onEnd() { await sayGoodbye(); },
          async onAction(result, slot) { await sayGoodbye(actionNotice(result, slot?.startAt)); },
          async onFailure() { await sayGoodbye(); },
          onSecurityViolation() { (input.reject ?? input.fail)(); },
        });
      } else if (localModel && !abort.signal.aborted) conversation = createLocalVoiceModelDialogue(localModel.request);
      return;
    }
    try {
      if (abort.signal.aborted) return;
      goodbyeMark = String(++promptId);
      input.play(ending.goodbye, goodbyeMark);
    } finally { ending.goodbye.fill(0); }
  }

  async function sayGoodbye(notice?: string) {
    if (abort.signal.aborted) return;
    const clip = notice !== undefined && deps.synthesizeReply
      ? await deps.synthesizeReply(`${notice} ${twilioGoodbyeText}`, abort.signal)
      : await deps.synthesizeGoodbye?.(abort.signal);
    if (clip === undefined) { if (!abort.signal.aborted) input.end(); return; }
    try {
      if (!abort.signal.aborted) {
        goodbyeMark = String(++promptId);
        input.play(clip, goodbyeMark);
      }
    } finally { clip.fill(0); }
  }

  async function recognize(utterance: Buffer) {
    recognizing = utterance;
    try {
      const text = await deps.recognize(utterance, abort.signal, intentConversation?.awaitingName ? 'NAME' : undefined);
      if (abort.signal.aborted) return;
      if (intentConversation) {
        utterance.fill(0);
        await intentConversation.submit(text);
        return;
      }
      if (conversation && localModel) {
        utterance.fill(0);
        const result = await conversation.submit({ transcript: text, known: localModel.knownValues(call) });
        if (!abort.signal.aborted) reportTurn(result.kind);
        return;
      }
      if (isPolishYes(text)) {
        contact.confirmCallerId();
        void ready().catch(fail);
      } else if (no.has(normalizePolishAnswer(text))) {
        contact.enterOtherContact();
        void prompt('ENTER_CONTACT').catch(fail);
      } else {
        void prompt('CONFIRM_CALLER_ID').catch(fail);
      }
    } finally {
      utterance.fill(0);
      recognizing = null;
    }
  }

  function start() {
    if (abort.signal.aborted) return;
    acceptingInput = true;
    void prompt(contact.state === 'CONFIRM_CALLER_ID' ? 'CONFIRM_CALLER_ID' : 'ENTER_CONTACT').catch(fail);
  }

  const readiness = input.onReady?.();
  if (readiness === undefined) start();
  else void readiness.then(start, fail);
  return {
    signal: abort.signal,
    mark(name: string) {
      if (name === goodbyeMark) {
        goodbyeMark = null;
        input.end();
        return;
      }
      if (pendingPrompt?.playing && name === pendingPrompt.mark) {
        if (audioLength === 0) pendingPrompt.played?.();
        pendingPrompt = null;
        voicedDuringPrompt = 0;
      }
    },
    media(frame: Buffer) {
      if (!acceptingInput || abort.signal.aborted || recognizing !== null || (!conversation && !intentConversation
        && contact.state !== 'CONFIRM_CALLER_ID')) return;
      const rms = phoneAudioRms(frame);
      const voiced = rms >= replyRms;
      const endOfUtteranceSamples = intentConversation ? intakeQuietSamples : shortAnswerQuietSamples;
      if (discardingUtterance) {
        quietSamples = voiced ? 0 : quietSamples + frame.length;
        if (quietSamples >= endOfUtteranceSamples) {
          discardingUtterance = false;
          resetAudio();
          reportTurn('REPEAT_DESCRIPTION');
        }
        return;
      }
      if (pendingPrompt !== null) {
        if (rms < interruptionRms) {
          if (audioLength > 0) resetAudio();
          return;
        }
        voicedDuringPrompt += frame.length;
        if (voicedDuringPrompt >= interruptionSamples) stopPrompt();
        if (abort.signal.aborted) return;
      }
      if (audioLength === 0 && !voiced) return;
      if (voiced) cancelNameReplyTimer();
      if (audioLength + frame.length > (conversation || intentConversation ? conversationAudioLimit : contactAudioLimit)) {
        resetAudio();
        if (conversation || intentConversation) discardingUtterance = true;
        else void prompt('CONFIRM_CALLER_ID').catch(fail);
        return;
      }
      audioLength += frame.copy(audio, audioLength);
      quietSamples = voiced ? 0 : quietSamples + frame.length;
      if (quietSamples >= endOfUtteranceSamples) {
        const utterance = Buffer.from(audio.subarray(0, audioLength));
        resetAudio();
        void recognize(utterance).catch(fail);
      }
    },
    dtmf(message: unknown) {
      if (!acceptingInput || abort.signal.aborted) return;
      const result = contact.receive(message);
      if (result === 'INVALID_CONTACT') void prompt('INVALID_CONTACT').catch(fail);
      if (result === 'CONTACT_READY') void ready().catch(fail);
    },
    close() {
      abort.abort();
      intentConversation?.close();
      intentConversation = undefined;
      actions?.close();
      actions = undefined;
      conversation?.close();
      conversation = undefined;
      stopPrompt();
      goodbyeMark = null;
      resetAudio();
      recognizing?.fill(0);
      contact.close();
    },
  };
}
