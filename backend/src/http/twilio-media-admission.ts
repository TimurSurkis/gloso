import { twilioVoiceProfile } from '../infrastructure/twilio-voice-api.js';
import type { MediaStreamsDependencies } from './twilio-media-streams.js';
import type { TwilioVoiceDependencies } from './twilio-voice-routes.js';

/** Only the configured test route can start AI on the non-production server. */
export function createMediaStreamsAdmission(
  { config, api, repository, admit }: {
    config: Pick<TwilioVoiceDependencies['config'],
      'TWILIO_VOICE_NUMBER' | 'TWILIO_MEDIA_STREAMS_TEST_NUMBER' | 'TWILIO_TEST_CALLER_NUMBER' | 'TWILIO_SECOND_TEST_CALLER_NUMBER'>;
    api: Pick<TwilioVoiceDependencies['api'], 'freshInbound'>;
    repository: Pick<TwilioVoiceDependencies['repository'], 'tenantForNumber'>;
    admit: TwilioVoiceDependencies['admit'];
  },
  isReady: () => boolean,
): MediaStreamsDependencies['admit'] {
  return async ({ callSid, to, from }) => {
    if (to !== (config.TWILIO_MEDIA_STREAMS_TEST_NUMBER ?? config.TWILIO_VOICE_NUMBER)
      || (from !== config.TWILIO_TEST_CALLER_NUMBER && from !== config.TWILIO_SECOND_TEST_CALLER_NUMBER)
      || !isReady()) return null;

    const occurredAt = await api.freshInbound(callSid, from, to);
    if (occurredAt === null) return null;
    const tenantId = await repository.tenantForNumber(to);
    if (tenantId === null) return null;
    const result = await admit.execute({ tenantId, providerProfileRef: twilioVoiceProfile,
      providerIncomingIdentity: callSid }, {
      binding: { profileRef: twilioVoiceProfile, callRef: callSid, aiRef: null },
      occurredAt, expectedVoiceNumber: to, voiceRuntime: 'media-streams',
    });
    if (result.status === 'REJECTED' || result.status === 'DEPENDENCY_UNAVAILABLE'
      || (result.status === 'ADMISSION_REPLAY' && result.aiState === 'REJECTED')) return 'TWILIO_FALLBACK';
    if (result.status !== 'ADMITTED') return null;
    return { call: { tenantId, callId: result.callId, binding: callSid }, allowedCountries: null,
      expiresAt: result.aiDeadlineAt.getTime() };
  };
}
