import { createPrivateKey } from 'node:crypto';
import { z } from 'zod';

const token = z.string().regex(/^[0-9a-f]{64}$/);
const mockProviderUrl = z.string().regex(/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/)
  .refine((value) => Number(value.slice('http://127.0.0.1:'.length)) <= 65_535);
const telegramBotToken = z.string().max(256).regex(/^[0-9]+:[A-Za-z0-9_-]+$/);
const telegramChatId = z.string().regex(/^-?[0-9]{1,20}$/);
const environmentSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PROVIDER_MODE: z.enum(['mock', 'twilio']),
  HTTP_HOST: z.enum(['127.0.0.1', '0.0.0.0']).optional(),
  GLOSO_NEON_STAGING: z.literal('enabled').optional(),
  GLOSO_STAGING_RELAY_REPLAY: z.literal('enabled').optional(),
  GLOSO_STAGING_RELAY_TIMEOUT: z.literal('enabled').optional(),
  VOICE_RUNTIME: z.enum(['sip', 'media-streams']).optional(),
  HTTP_PORT: z.string().regex(/^(0|[1-9][0-9]{0,4})$/).default('3000')
    .transform(Number).pipe(z.number().int().min(0).max(65_535)),
  ADMIN_API_TOKEN: token,
  ADMIN_API_PREVIOUS_TOKEN: token.optional(),
  MOCK_PROVIDER_URL: mockProviderUrl.optional(),
  MOCK_CALL_EVENTS_TOKEN: token.optional(),
  // R-06 local delivery: all three are required together. The API URL is
  // loopback-only because production/live Telegram remains out of scope.
  TELEGRAM_BOT_TOKEN: telegramBotToken.optional(),
  TELEGRAM_CHAT_ID: telegramChatId.optional(),
  TELEGRAM_API_URL: mockProviderUrl.optional(),
});

const phone = z.string().regex(/^\+[1-9]\d{1,14}$/);
const twilioSchema = z.object({
  VOICE_RUNTIME: z.enum(['sip', 'media-streams']).default('sip'),
  TWILIO_PUBLIC_ORIGIN: z.string().max(512).refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value && url.port === '';
  }),
  TWILIO_ACCOUNT_SID: z.string().regex(/^AC[0-9a-f]{32}$/i),
  TWILIO_AUTH_TOKEN: z.string().regex(/^[0-9a-f]{32}$/i),
  TWILIO_VOICE_NUMBER: phone,
  TWILIO_MEDIA_STREAMS_TEST_NUMBER: phone.optional(),
  TWILIO_TEST_CALLER_NUMBER: phone,
  TWILIO_SECOND_TEST_CALLER_NUMBER: phone.optional(),
  ELEVENLABS_SIP_USERNAME: z.string().regex(/^[a-z0-9_.-]{1,64}$/i).optional(),
  ELEVENLABS_SIP_PASSWORD: z.string().min(1).max(256).refine((value) => !/[\u0000-\u001f\ufffe\uffff]/u.test(value)).optional(),
  ELEVENLABS_TOOLS_TOKEN: token.optional(),
});
export type TwilioVoiceConfig = Omit<z.infer<typeof twilioSchema>, 'VOICE_RUNTIME'> & {
  voiceRuntime: 'sip' | 'media-streams';
};

export function mediaStreamsEnabled(voice: Readonly<TwilioVoiceConfig> | undefined): boolean {
  return voice?.voiceRuntime === 'media-streams' || voice?.TWILIO_MEDIA_STREAMS_TEST_NUMBER !== undefined;
}

const twilioSmsSchema = z.object({
  TWILIO_API_KEY_SID: z.string().regex(/^SK[0-9a-f]{32}$/i),
  TWILIO_API_KEY_SECRET: z.string().regex(/^[0-9a-z]{16,128}$/i),
  TWILIO_MESSAGING_SERVICE_SID: z.string().regex(/^MG[0-9a-f]{32}$/i),
  TWILIO_SMS_TEST_RECIPIENT: z.string().regex(/^\+48[1-9]\d{8}$/),
});
export type TwilioSmsConfig = z.infer<typeof twilioSmsSchema>;

const stagingCalendarId = z.string().max(1024).regex(/^[A-Za-z0-9._%+-]+@group\.calendar\.google\.com$/);
const serviceAccountSchema = z.object({
  type: z.literal('service_account'),
  client_email: z.email().max(254).endsWith('.iam.gserviceaccount.com'),
  private_key: z.string().max(16_384),
});

function readStagingCalendar(calendarRef: string | undefined, json: string | undefined) {
  try {
    if (json === undefined || json.length > 32_768) throw new Error();
    const account = serviceAccountSchema.parse(JSON.parse(json));
    if (createPrivateKey(account.private_key).asymmetricKeyType !== 'rsa') throw new Error();
    return Object.freeze({ allowedCalendarRef: stagingCalendarId.parse(calendarRef),
      client_email: account.client_email, private_key: account.private_key });
  } catch {
    throw new ConfigurationError('CONFIGURATION_INVALID');
  }
}

export class ConfigurationError extends Error {
  constructor(readonly code: 'CONFIGURATION_INVALID' | 'PRODUCTION_NOT_SUPPORTED') {
    super(code);
    this.name = 'ConfigurationError';
  }
}

export interface RuntimeConfig {
  readonly environment: 'development' | 'test' | 'production';
  readonly providerMode: 'mock' | 'twilio';
  readonly host: '127.0.0.1' | '0.0.0.0';
  readonly port: number;
  readonly adminTokens: readonly string[];
  /** Local external mock control plane; absent means a fail-closed Calendar. */
  readonly mockProviderUrl?: string;
  readonly mockCallEventsToken?: string;
  readonly twilioVoice?: Readonly<TwilioVoiceConfig>;
  readonly twilioSms?: Readonly<TwilioSmsConfig>;
  readonly stagingRelayReplay?: true;
  readonly stagingRelayTimeout?: true;
  readonly stagingCalendar?: ReturnType<typeof readStagingCalendar>;
  /** Local R-06 Telegram delivery target; absent disables the alert worker. */
  readonly telegram?: {
    readonly apiUrl: string;
    readonly botToken: string;
    readonly chatId: string;
  };
}

export function assertLocalRuntime(environment: string, providerMode: string): void {
  if (environment === 'production') throw new ConfigurationError('PRODUCTION_NOT_SUPPORTED');
  if (!['development', 'test'].includes(environment) || !['mock', 'twilio'].includes(providerMode)) {
    throw new ConfigurationError('CONFIGURATION_INVALID');
  }
}

export function readConfig(env: NodeJS.ProcessEnv): RuntimeConfig {
  // Reject production before inspecting secrets or potentially malformed input.
  if (env.NODE_ENV === 'production') throw new ConfigurationError('PRODUCTION_NOT_SUPPORTED');
  const result = environmentSchema.safeParse(env);
  if (!result.success) throw new ConfigurationError('CONFIGURATION_INVALID');
  const value = result.data;
  assertLocalRuntime(value.NODE_ENV, value.PROVIDER_MODE);
  if (value.PROVIDER_MODE !== 'twilio' && (value.VOICE_RUNTIME !== undefined || env.TWILIO_MEDIA_STREAMS_TEST_NUMBER !== undefined)) {
    throw new ConfigurationError('CONFIGURATION_INVALID');
  }
  const staging = value.GLOSO_NEON_STAGING === 'enabled';
  if ((staging && (value.NODE_ENV !== 'test' || value.PROVIDER_MODE !== 'twilio'))
    || (!staging && value.HTTP_HOST === '0.0.0.0')) throw new ConfigurationError('CONFIGURATION_INVALID');
  if (value.ADMIN_API_TOKEN === value.ADMIN_API_PREVIOUS_TOKEN) {
    throw new ConfigurationError('CONFIGURATION_INVALID');
  }
  const adminTokens = [value.ADMIN_API_TOKEN];
  if (value.ADMIN_API_PREVIOUS_TOKEN !== undefined) adminTokens.push(value.ADMIN_API_PREVIOUS_TOKEN);
  let twilioVoice: RuntimeConfig['twilioVoice'];
  if (value.PROVIDER_MODE === 'twilio') {
    const live = twilioSchema.safeParse(env);
    if (!live.success) throw new ConfigurationError('CONFIGURATION_INVALID');
    const legacyValues = [live.data.ELEVENLABS_SIP_USERNAME, live.data.ELEVENLABS_SIP_PASSWORD,
      live.data.ELEVENLABS_TOOLS_TOKEN];
    const hasLegacyValues = legacyValues.some((entry) => entry !== undefined);
    const completeSipConfig = live.data.ELEVENLABS_SIP_USERNAME !== undefined
      && live.data.ELEVENLABS_SIP_PASSWORD !== undefined && live.data.ELEVENLABS_TOOLS_TOKEN !== undefined;
    const mediaTestNumber = live.data.TWILIO_MEDIA_STREAMS_TEST_NUMBER;
    if ((live.data.VOICE_RUNTIME === 'sip' && !completeSipConfig)
      || (live.data.VOICE_RUNTIME === 'media-streams' && hasLegacyValues)
      || (mediaTestNumber !== undefined && (live.data.VOICE_RUNTIME !== 'sip' || mediaTestNumber === live.data.TWILIO_VOICE_NUMBER))
      || adminTokens.includes(live.data.TWILIO_AUTH_TOKEN)
      || (live.data.ELEVENLABS_TOOLS_TOKEN !== undefined && adminTokens.includes(live.data.ELEVENLABS_TOOLS_TOKEN))
      || value.MOCK_PROVIDER_URL !== undefined || value.MOCK_CALL_EVENTS_TOKEN !== undefined
      || env.TOOLS_MOCK_TOKEN !== undefined || env.LOCAL_ADMIN_API !== undefined || env.LOCAL_ADMIN_FIXTURES_JSON !== undefined
      || value.TELEGRAM_BOT_TOKEN !== undefined || value.TELEGRAM_CHAT_ID !== undefined || value.TELEGRAM_API_URL !== undefined) {
      throw new ConfigurationError('CONFIGURATION_INVALID');
    }
    const { VOICE_RUNTIME, ...voiceConfig } = live.data;
    twilioVoice = Object.freeze({ ...voiceConfig, voiceRuntime: VOICE_RUNTIME });
  }
  let twilioSms: RuntimeConfig['twilioSms'];
  if (Object.keys(twilioSmsSchema.shape).some((key) => env[key] !== undefined)) {
    const sms = twilioSmsSchema.safeParse(env);
    if (!sms.success || value.NODE_ENV !== 'test' || twilioVoice === undefined
      || [twilioVoice.TWILIO_VOICE_NUMBER, twilioVoice.TWILIO_MEDIA_STREAMS_TEST_NUMBER].includes(sms.data.TWILIO_SMS_TEST_RECIPIENT)
      || [twilioVoice.TWILIO_AUTH_TOKEN, twilioVoice.ELEVENLABS_TOOLS_TOKEN, ...adminTokens]
        .some((secret) => secret !== undefined && secret === sms.data.TWILIO_API_KEY_SECRET)) {
      throw new ConfigurationError('CONFIGURATION_INVALID');
    }
    twilioSms = Object.freeze(sms.data);
  }
  const stagingRelayReplay = value.GLOSO_STAGING_RELAY_REPLAY === 'enabled';
  const stagingRelayTimeout = value.GLOSO_STAGING_RELAY_TIMEOUT === 'enabled';
  if ((stagingRelayReplay || stagingRelayTimeout) && (!staging || twilioSms === undefined)) {
    throw new ConfigurationError('CONFIGURATION_INVALID');
  }
  const calendarId = env['GLOSO_STAGING_GOOGLE_CALENDAR_ID'];
  const calendarJson = env['GLOSO_STAGING_GOOGLE_SERVICE_ACCOUNT_JSON'];
  let stagingCalendar: RuntimeConfig['stagingCalendar'];
  if (calendarId !== undefined || calendarJson !== undefined) {
    if (!staging || twilioSms === undefined) throw new ConfigurationError('CONFIGURATION_INVALID');
    stagingCalendar = readStagingCalendar(calendarId, calendarJson);
  }
  const mockCallEventsToken = value.MOCK_CALL_EVENTS_TOKEN;
  if (mockCallEventsToken !== undefined && (value.MOCK_PROVIDER_URL === undefined
    || adminTokens.includes(mockCallEventsToken) || mockCallEventsToken === env['TOOLS_MOCK_TOKEN'])) {
    throw new ConfigurationError('CONFIGURATION_INVALID');
  }
  let telegram: RuntimeConfig['telegram'];
  if (value.TELEGRAM_BOT_TOKEN !== undefined) {
    if (value.TELEGRAM_CHAT_ID === undefined || value.TELEGRAM_API_URL === undefined)
      throw new ConfigurationError('CONFIGURATION_INVALID');
    telegram = Object.freeze({ apiUrl: value.TELEGRAM_API_URL, botToken: value.TELEGRAM_BOT_TOKEN,
      chatId: value.TELEGRAM_CHAT_ID });
  } else if (value.TELEGRAM_CHAT_ID !== undefined || value.TELEGRAM_API_URL !== undefined) {
    throw new ConfigurationError('CONFIGURATION_INVALID');
  }
  return Object.freeze({
    environment: value.NODE_ENV,
    providerMode: value.PROVIDER_MODE,
    host: value.HTTP_HOST ?? (staging ? '0.0.0.0' : '127.0.0.1'),
    port: value.HTTP_PORT,
    ...(stagingRelayReplay ? { stagingRelayReplay } : {}),
    ...(stagingRelayTimeout ? { stagingRelayTimeout } : {}),
    ...(stagingCalendar === undefined ? {} : { stagingCalendar }),
    adminTokens: Object.freeze(adminTokens),
    ...(value.MOCK_PROVIDER_URL === undefined ? {} : { mockProviderUrl: value.MOCK_PROVIDER_URL }),
    ...(mockCallEventsToken === undefined ? {} : { mockCallEventsToken }),
    ...(twilioVoice === undefined ? {} : { twilioVoice }),
    ...(twilioSms === undefined ? {} : { twilioSms }),
    ...(telegram === undefined ? {} : { telegram }),
  });
}
