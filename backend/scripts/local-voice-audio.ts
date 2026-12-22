export {
  decodeMuLaw,
  encodeMuLaw,
  firstAudibleSample,
  localVoiceAudioLimits,
  LocalVoiceAudioError,
  markSyntheticSpeechEnd,
  pcmToPhoneAudio,
  phoneAudioToWav,
  replaySyntheticPhoneAudio,
} from '../src/infrastructure/local-voice-audio.js';
export type { DetectedUtterance, LocalVoiceAudioErrorCode } from '../src/infrastructure/local-voice-audio.js';
