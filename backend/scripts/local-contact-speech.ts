import type { ContactDialogueDependencies, ContactPrompt } from '../src/infrastructure/twilio-contact-dialogue.js';
import { twilioGoodbyeText } from '../src/infrastructure/twilio-voice-api.js';
import { makePiper, ProbeFailure, transcribe } from './local-voice-engines.js';

const promptText: Record<ContactPrompt, string> = {
  CONFIRM_CALLER_ID: 'Czy możemy oddzwonić na numer, z którego dzwonisz? Powiedz tak lub nie.',
  ENTER_CONTACT: 'Wpisz numer telefonu na klawiaturze. Polski numer ma dziewięć cyfr. Numer zagraniczny zacznij od dwóch zer. Zakończ krzyżykiem. Gwiazdka kasuje wpisany numer.',
  INVALID_CONTACT: 'Ten numer jest nieprawidłowy. Wpisz go ponownie i zakończ krzyżykiem.',
};

export async function makeLocalContactSpeech(config: {
  whisperSmallPort: number;
  piperBinary: string;
  piperModel: string;
}): Promise<Pick<ContactDialogueDependencies, 'recognize' | 'synthesize'> & {
  synthesizeGoodbye: (signal: AbortSignal) => Promise<Buffer>;
}> {
  if (process.env.NODE_ENV !== 'test' && process.env.NODE_ENV !== 'development') {
    throw new Error('LOCAL_MEDIA_STREAMS_ONLY');
  }
  if (!Number.isInteger(config.whisperSmallPort) || config.whisperSmallPort < 1 || config.whisperSmallPort > 65535) {
    throw new ProbeFailure('BAD_CONFIGURATION');
  }
  const speak = await makePiper(config.piperBinary, config.piperModel);
  return {
    recognize: (audio, signal) => transcribe(config.whisperSmallPort, audio, undefined, signal),
    synthesize: (prompt, signal) => speak(promptText[prompt], signal),
    synthesizeGoodbye: (signal) => speak(twilioGoodbyeText, signal),
  };
}
