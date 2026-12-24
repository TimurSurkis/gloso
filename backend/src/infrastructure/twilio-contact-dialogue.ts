import { phoneAudioRms } from './mu-law.js';
import type { CallContext } from '../modules/calls/domain/call-context.js';
import { TwilioContactInput } from './twilio-contact-input.js';
import { createCallLocalVoiceActionPort, type CallLocalVoiceActionPort, type CallLocalVoiceActionUseCases,
  type CallLocalVoiceContext } from './call-local-voice-action-port.js';
import { createLocalVoiceIntentDialogue, type StructuredIntentRequest } from './local-voice-intent-dialogue.js';
import {
  createLocalVoiceModelDialogue, type LocalVoiceKnownValues, type LocalVoiceModelRequest, type LocalVoiceTurnResult,
} from './local-voice-model-dialogue.js';

export type ContactPrompt = 'CONFIRM_CALLER_ID' | 'ENTER_CONTACT' | 'INVALID_CONTACT';

export interface ContactDialogueDependencies {
  /** Receives a complete μ-law utterance for local recognition. */
  readonly recognize: (audio: Buffer, signal: AbortSignal) => Promise<string>;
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

const yes = new Set(['tak', 'tak proszę', 'tak prosze']);
const no = new Set(['nie', 'nie podam inny numer']);
const contactAudioLimit = 3 * 8000;
const conversationAudioLimit = 10 * 8000;
const interruptionSamples = 480; // 60 ms of consecutive voiced audio at 8 kHz.
const endOfUtteranceSamples = 3200;

export function startContactDialogue(input: {
  call: CallContext;
  streamSid: string;
  from: string | null;
  allowedCountries: readonly string[] | null;
  deps: ContactDialogueDependencies;
  abortController?: AbortController;
  trustedContext?: CallLocalVoiceContext;
  onReady?: () => void;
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
  let pendingPrompt: { mark: string; abort: AbortController; playing: boolean } | null = null;
  let goodbyeMark: string | null = null;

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

  function stopPrompt() {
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
          async onClarify(reply) {
            if (!deps.synthesizeReply) return;
            const clip = await deps.synthesizeReply(reply, abort.signal);
            try {
              if (!abort.signal.aborted) {
                const next = { mark: String(++promptId), abort: new AbortController(), playing: true };
                pendingPrompt = next;
                input.play(clip, next.mark);
              }
            } finally { clip.fill(0); }
          },
          async onEnd() { await sayGoodbye(); },
          async onAction() { await sayGoodbye(); },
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

  async function sayGoodbye() {
    if (!deps.synthesizeGoodbye || abort.signal.aborted) { input.end(); return; }
    const clip = await deps.synthesizeGoodbye(abort.signal);
    try {
      if (!abort.signal.aborted) goodbyeMark = String(++promptId), input.play(clip, goodbyeMark);
    } finally { clip.fill(0); }
  }

  async function recognize(utterance: Buffer) {
    recognizing = utterance;
    try {
      const text = await deps.recognize(utterance, abort.signal);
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
      const normalized = text.normalize('NFC').toLocaleLowerCase('pl').replace(/[.,!]+/g, ' ').trim().replace(/\s+/g, ' ');
      if (yes.has(normalized)) {
        contact.confirmCallerId();
        void ready().catch(fail);
      } else if (no.has(normalized)) {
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

  input.onReady?.();
  void prompt(contact.state === 'CONFIRM_CALLER_ID' ? 'CONFIRM_CALLER_ID' : 'ENTER_CONTACT').catch(fail);
  return {
    signal: abort.signal,
    mark(name: string) {
      if (name === goodbyeMark) {
        goodbyeMark = null;
        input.end();
        return;
      }
      if (pendingPrompt?.playing && name === pendingPrompt.mark) {
        pendingPrompt = null;
        voicedDuringPrompt = 0;
      }
    },
    media(frame: Buffer) {
      if (abort.signal.aborted || recognizing !== null || (!conversation && !intentConversation
        && contact.state !== 'CONFIRM_CALLER_ID')) return;
      const voiced = phoneAudioRms(frame) >= 250;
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
        if (!voiced) {
          if (audioLength > 0) resetAudio();
          return;
        }
        voicedDuringPrompt += frame.length;
        if (voicedDuringPrompt >= interruptionSamples) stopPrompt();
        if (abort.signal.aborted) return;
      }
      if (audioLength === 0 && !voiced) return;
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
