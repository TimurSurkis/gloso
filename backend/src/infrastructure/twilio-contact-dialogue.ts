import { phoneAudioRms } from './mu-law.js';
import type { CallContext } from '../modules/calls/domain/call-context.js';
import { TwilioContactInput } from './twilio-contact-input.js';

export type ContactPrompt = 'CONFIRM_CALLER_ID' | 'ENTER_CONTACT' | 'INVALID_CONTACT';

export interface ContactDialogueDependencies {
  /** Receives only a local, complete μ-law utterance in the confirmation step. */
  readonly recognize: (audio: Buffer, signal: AbortSignal) => Promise<string>;
  readonly synthesize: (prompt: ContactPrompt, signal: AbortSignal) => Promise<Buffer>;
  /** Server-side integration supplies all other already-confirmed request fields. */
  readonly onContactReady: (call: CallContext, submit: TwilioContactInput['submit']) => Promise<void>;
}

const yes = new Set(['tak', 'tak proszę', 'tak prosze']);
const no = new Set(['nie', 'nie podam inny numer']);
const audioLimit = 3 * 8000;

export function startContactDialogue(input: {
  call: CallContext;
  streamSid: string;
  from: string | null;
  allowedCountries: readonly string[] | null;
  deps: ContactDialogueDependencies;
  play: (audio: Buffer, mark: string) => void;
  fail: () => void;
}) {
  const { call, deps } = input;
  const contact = new TwilioContactInput(input);
  const abort = new AbortController();
  const audio = Buffer.alloc(audioLimit);
  let audioLength = 0;
  let quietSamples = 0;
  let prompting = false;
  let recognizing: Buffer | null = null;
  let promptId = 0;
  let pendingMark: string | null = null;

  function fail() {
    if (!abort.signal.aborted) input.fail();
  }

  function resetAudio() {
    audio.fill(0);
    audioLength = 0;
    quietSamples = 0;
  }

  async function prompt(kind: ContactPrompt) {
    const mark = String(++promptId);
    pendingMark = mark;
    prompting = true;
    const clip = await deps.synthesize(kind, abort.signal);
    try {
      if (!abort.signal.aborted && pendingMark === mark) input.play(clip, mark);
    } finally { clip.fill(0); }
  }

  async function ready() {
    pendingMark = null;
    await deps.onContactReady(call, contact.submit.bind(contact));
  }

  async function recognize(utterance: Buffer) {
    recognizing = utterance;
    try {
      const text = await deps.recognize(utterance, abort.signal);
      if (abort.signal.aborted) return;
      const normalized = text.normalize('NFC').toLocaleLowerCase('pl').replace(/[.,!]+/g, ' ').trim().replace(/\s+/g, ' ');
      if (yes.has(normalized)) {
        contact.confirmCallerId();
        await ready();
      } else if (no.has(normalized)) {
        contact.enterOtherContact();
        await prompt('ENTER_CONTACT');
      } else {
        await prompt('CONFIRM_CALLER_ID');
      }
    } finally {
      utterance.fill(0);
      recognizing = null;
    }
  }

  void prompt(contact.state === 'CONFIRM_CALLER_ID' ? 'CONFIRM_CALLER_ID' : 'ENTER_CONTACT').catch(fail);
  return {
    mark(name: string) {
      if (name === pendingMark) {
        pendingMark = null;
        prompting = false;
      }
    },
    media(frame: Buffer) {
      if (contact.state !== 'CONFIRM_CALLER_ID' || prompting || recognizing !== null) return;
      const voiced = phoneAudioRms(frame) >= 250;
      if (audioLength === 0 && !voiced) return;
      if (audioLength + frame.length > audio.length) {
        resetAudio();
        void prompt('CONFIRM_CALLER_ID').catch(fail);
        return;
      }
      audioLength += frame.copy(audio, audioLength);
      quietSamples = voiced ? 0 : quietSamples + frame.length;
      if (quietSamples >= 3200) {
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
      resetAudio();
      recognizing?.fill(0);
      contact.close();
    },
  };
}
