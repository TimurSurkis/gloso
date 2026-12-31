import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigurationError, assertLocalRuntime, readConfig } from '../../src/config.js';
import { newToken } from '../helpers/config.js';

describe('runtime configuration', () => {
  const valid = () => ({ NODE_ENV: 'test', PROVIDER_MODE: 'mock', ADMIN_API_TOKEN: newToken() });

  it('keeps mock mode explicit and binds loopback', () => {
    const config = readConfig(valid());
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(3000);
    expect(config.providerMode).toBe('mock');
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.adminTokens)).toBe(true);
  });

  it.each(['production', 'invalid'])('rejects unsupported environment %s', (environment) => {
    expect(() => readConfig({ ...valid(), NODE_ENV: environment })).toThrow(ConfigurationError);
  });

  it.each([undefined, 'live', 'MOCK', ''])('rejects unconfigured/unsupported providers %s', (mode) => {
    expect(() => readConfig({ ...valid(), PROVIDER_MODE: mode })).toThrow('CONFIGURATION_INVALID');
  });

  it.each(['0.0.0.0', 'localhost', '::', 'example.invalid'])('rejects non-loopback bind %s', (host) => {
    expect(() => readConfig({ ...valid(), HTTP_HOST: host })).toThrow('CONFIGURATION_INVALID');
  });

  it.each(['01', '-1', '1.5', '65536', 'true', '1e3', ''])('rejects malformed port %s', (port) => {
    expect(() => readConfig({ ...valid(), HTTP_PORT: port })).toThrow('CONFIGURATION_INVALID');
  });

  it.each(['0', '3000', '65535'])('accepts explicit port %s', (port) => {
    expect(readConfig({ ...valid(), HTTP_PORT: port }).port).toBe(Number(port));
  });

  it('requires a 32-byte hex token and never echoes invalid content', () => {
    try {
      readConfig({ ...valid(), ADMIN_API_TOKEN: 'PII_SENTINEL contact payload' });
      expect.unreachable();
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ConfigurationError);
      expect(String(error)).not.toContain('PII_SENTINEL');
      expect(String(error)).toContain('CONFIGURATION_INVALID');
    }
  });

  it('allows two different token generations and rejects duplicate rotation', () => {
    const env = valid();
    expect(readConfig({ ...env, ADMIN_API_PREVIOUS_TOKEN: newToken() }).adminTokens).toHaveLength(2);
    expect(() => readConfig({ ...env, ADMIN_API_PREVIOUS_TOKEN: env.ADMIN_API_TOKEN })).toThrow('CONFIGURATION_INVALID');
  });

  it('opts into mock call events only with a distinct credential and loopback mock', () => {
    const config = valid();
    const secret = newToken();
    const env = { ...config, MOCK_PROVIDER_URL: 'http://127.0.0.1:8080', MOCK_CALL_EVENTS_TOKEN: secret };
    expect(readConfig(env).mockCallEventsToken).toBe(secret);
    expect(readConfig(config).mockCallEventsToken).toBeUndefined();
    expect(() => readConfig({ ...env, MOCK_PROVIDER_URL: undefined })).toThrow('CONFIGURATION_INVALID');
    expect(() => readConfig({ ...env, MOCK_CALL_EVENTS_TOKEN: config.ADMIN_API_TOKEN })).toThrow('CONFIGURATION_INVALID');
    expect(() => readConfig({ ...env, ADMIN_API_PREVIOUS_TOKEN: secret })).toThrow('CONFIGURATION_INVALID');
    expect(() => readConfig({ ...env, TOOLS_MOCK_TOKEN: secret })).toThrow('CONFIGURATION_INVALID');
    expect(() => readConfig({ ...env, NODE_ENV: 'production' })).toThrow('PRODUCTION_NOT_SUPPORTED');
  });

  it('requires explicit, isolated Twilio configuration for the local live route', () => {
    const env = { ...valid(), PROVIDER_MODE: 'twilio', TWILIO_PUBLIC_ORIGIN: 'https://voice.example',
      TWILIO_ACCOUNT_SID: `AC${'1'.repeat(32)}`, TWILIO_AUTH_TOKEN: '2'.repeat(32),
      TWILIO_VOICE_NUMBER: '+15005550001', TWILIO_TEST_CALLER_NUMBER: '+15005550002',
      ELEVENLABS_SIP_USERNAME: 'agent', ELEVENLABS_SIP_PASSWORD: 'fixture', ELEVENLABS_TOOLS_TOKEN: newToken() };
    expect(readConfig(env).twilioVoice?.voiceRuntime).toBe('sip');
    expect(readConfig({ ...env, VOICE_RUNTIME: 'sip' }).twilioVoice?.voiceRuntime).toBe('sip');
    expect(readConfig({ ...env, TWILIO_MEDIA_STREAMS_TEST_NUMBER: '+15005550003' }).twilioVoice)
      .toMatchObject({ voiceRuntime: 'sip', TWILIO_MEDIA_STREAMS_TEST_NUMBER: '+15005550003' });
    expect(() => readConfig({ ...env, TWILIO_MEDIA_STREAMS_TEST_NUMBER: env.TWILIO_VOICE_NUMBER })).toThrow('CONFIGURATION_INVALID');
    expect(readConfig(env).twilioVoice?.TWILIO_PUBLIC_ORIGIN).toBe(env.TWILIO_PUBLIC_ORIGIN);
    expect(readConfig(env).twilioSms).toBeUndefined();
    const sms = { TWILIO_API_KEY_SID: `SK${'3'.repeat(32)}`, TWILIO_API_KEY_SECRET: '4'.repeat(32),
      TWILIO_MESSAGING_SERVICE_SID: `MG${'5'.repeat(32)}`, TWILIO_SMS_TEST_RECIPIENT: '+48500111222' };
    expect(readConfig({ ...env, ...sms }).twilioSms).toEqual(sms);
    expect(() => readConfig({ ...valid(), ...sms })).toThrow('CONFIGURATION_INVALID');
    expect(() => readConfig({ ...env, ...sms, NODE_ENV: 'development' })).toThrow('CONFIGURATION_INVALID');
    expect(() => readConfig({ ...env, ...sms, TWILIO_API_KEY_SECRET: undefined })).toThrow('CONFIGURATION_INVALID');
    expect(readConfig({ ...env, ...sms, TWILIO_TEST_CALLER_NUMBER: sms.TWILIO_SMS_TEST_RECIPIENT }).twilioSms).toEqual(sms);
    expect(() => readConfig({ ...env, ...sms, TWILIO_VOICE_NUMBER: sms.TWILIO_SMS_TEST_RECIPIENT }))
      .toThrow('CONFIGURATION_INVALID');
    const hosted = { ...env, GLOSO_NEON_STAGING: 'enabled' };
    expect(readConfig(hosted).host).toBe('0.0.0.0');
    const replay = { GLOSO_STAGING_RELAY_REPLAY: 'enabled' };
    expect(readConfig({ ...hosted, ...sms }).stagingRelayReplay).toBeUndefined();
    expect(readConfig({ ...hosted, ...sms, ...replay }).stagingRelayReplay).toBe(true);
    expect(() => readConfig({ ...hosted, ...replay })).toThrow('CONFIGURATION_INVALID');
    expect(() => readConfig({ ...env, ...sms, ...replay })).toThrow('CONFIGURATION_INVALID');
    expect(() => readConfig({ ...hosted, ...sms, ...replay, NODE_ENV: 'production' })).toThrow('PRODUCTION_NOT_SUPPORTED');
    const timeout = { GLOSO_STAGING_RELAY_TIMEOUT: 'enabled' };
    expect(readConfig({ ...hosted, ...sms }).stagingRelayTimeout).toBeUndefined();
    expect(readConfig({ ...hosted, ...sms, ...timeout }).stagingRelayTimeout).toBe(true);
    expect(() => readConfig({ ...hosted, ...timeout })).toThrow('CONFIGURATION_INVALID');
    expect(() => readConfig({ ...env, ...sms, ...timeout })).toThrow('CONFIGURATION_INVALID');
    expect(() => readConfig({ ...hosted, ...sms, ...timeout, NODE_ENV: 'production' })).toThrow('PRODUCTION_NOT_SUPPORTED');
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const account = { type: 'service_account', client_email: 'staging@example.iam.gserviceaccount.com',
      private_key: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString() };
    const google = { GLOSO_STAGING_GOOGLE_CALENDAR_ID: 'fixture@group.calendar.google.com',
      GLOSO_STAGING_GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify(account) };
    expect(readConfig({ ...hosted, ...sms }).stagingCalendar).toBeUndefined();
    expect(readConfig({ ...hosted, ...sms, ...google }).stagingCalendar).toMatchObject({
      allowedCalendarRef: google.GLOSO_STAGING_GOOGLE_CALENDAR_ID, client_email: account.client_email,
    });
    expect(() => readConfig({ ...env, ...sms, ...google })).toThrow('CONFIGURATION_INVALID');
    expect(() => readConfig({ ...hosted, ...google })).toThrow('CONFIGURATION_INVALID');
    expect(() => readConfig({ ...hosted, ...sms, ...google, NODE_ENV: 'production' })).toThrow('PRODUCTION_NOT_SUPPORTED');
    expect(() => readConfig({ ...hosted, ...sms, ...google, GLOSO_STAGING_GOOGLE_CALENDAR_ID: 'primary' }))
      .toThrow('CONFIGURATION_INVALID');
    expect(() => readConfig({ ...hosted, ...sms, ...google, GLOSO_STAGING_GOOGLE_SERVICE_ACCOUNT_JSON: undefined }))
      .toThrow('CONFIGURATION_INVALID');
    expect(() => readConfig({ ...hosted, ...sms, ...google, GLOSO_STAGING_GOOGLE_SERVICE_ACCOUNT_JSON: 'SECRET_SENTINEL' }))
      .toThrow(/^CONFIGURATION_INVALID$/);
    expect(readConfig({ ...hosted, HTTP_HOST: '127.0.0.1' }).host).toBe('127.0.0.1');
    expect(() => readConfig({ ...hosted, NODE_ENV: 'development' })).toThrow('CONFIGURATION_INVALID');
    expect(() => readConfig({ ...hosted, PROVIDER_MODE: 'mock' })).toThrow('CONFIGURATION_INVALID');
    for (const changes of [{ MOCK_PROVIDER_URL: 'http://127.0.0.1:8080' }, { TOOLS_MOCK_TOKEN: newToken() },
      { LOCAL_ADMIN_API: 'enabled' }, { ELEVENLABS_TOOLS_TOKEN: env.ADMIN_API_TOKEN },
      { TWILIO_PUBLIC_ORIGIN: 'https://voice.example/path' }, { TWILIO_TEST_CALLER_NUMBER: undefined }]) {
      expect(() => readConfig({ ...env, ...changes })).toThrow('CONFIGURATION_INVALID');
    }
    expect(() => readConfig({ ...env, NODE_ENV: 'production' })).toThrow('PRODUCTION_NOT_SUPPORTED');
  });

  it('selects Media Streams explicitly without requiring or accepting ElevenLabs settings', () => {
    const env = { ...valid(), PROVIDER_MODE: 'twilio', VOICE_RUNTIME: 'media-streams',
      TWILIO_PUBLIC_ORIGIN: 'https://voice.example', TWILIO_ACCOUNT_SID: `AC${'1'.repeat(32)}`,
      TWILIO_AUTH_TOKEN: '2'.repeat(32), TWILIO_VOICE_NUMBER: '+15005550001',
      TWILIO_TEST_CALLER_NUMBER: '+15005550002' };
    const config = readConfig(env);
    expect(config.twilioVoice?.voiceRuntime).toBe('media-streams');
    expect(config.twilioVoice?.ELEVENLABS_SIP_USERNAME).toBeUndefined();
    expect(config.twilioVoice?.ELEVENLABS_SIP_PASSWORD).toBeUndefined();
    expect(config.twilioVoice?.ELEVENLABS_TOOLS_TOKEN).toBeUndefined();
    expect(() => readConfig({ ...env, TWILIO_MEDIA_STREAMS_TEST_NUMBER: '+15005550003' })).toThrow('CONFIGURATION_INVALID');

    for (const [key, value] of [
      ['ELEVENLABS_SIP_USERNAME', 'agent'],
      ['ELEVENLABS_SIP_PASSWORD', 'fixture'],
      ['ELEVENLABS_TOOLS_TOKEN', newToken()],
    ] as const) {
      expect(() => readConfig({ ...env, [key]: value })).toThrow('CONFIGURATION_INVALID');
    }
    expect(() => readConfig({ ...env, ELEVENLABS_TOOLS_TOKEN: env.ADMIN_API_TOKEN }))
      .toThrow('CONFIGURATION_INVALID');
    expect(() => readConfig({ ...env, TWILIO_AUTH_TOKEN: env.ADMIN_API_TOKEN })).toThrow('CONFIGURATION_INVALID');
    for (const changes of [
      { MOCK_PROVIDER_URL: 'http://127.0.0.1:8080' },
      { MOCK_CALL_EVENTS_TOKEN: newToken() },
      { TOOLS_MOCK_TOKEN: newToken() },
      { LOCAL_ADMIN_API: 'enabled' },
      { LOCAL_ADMIN_FIXTURES_JSON: '{}' },
      { TELEGRAM_BOT_TOKEN: '123456:TEST_TOKEN_VALUE' },
      { TELEGRAM_CHAT_ID: '-100123' },
      { TELEGRAM_API_URL: 'http://127.0.0.1:8080' },
      { TWILIO_PUBLIC_ORIGIN: 'https://voice.example/path' },
      { TWILIO_ACCOUNT_SID: 'invalid' },
      { TWILIO_AUTH_TOKEN: 'invalid' },
    ]) {
      expect(() => readConfig({ ...env, ...changes })).toThrow('CONFIGURATION_INVALID');
    }
    expect(() => readConfig({ ...env, NODE_ENV: 'production' })).toThrow('PRODUCTION_NOT_SUPPORTED');
  });

  it('rejects an unsupported or non-Twilio voice runtime selector', () => {
    expect(() => readConfig({ ...valid(), VOICE_RUNTIME: 'media-streams' })).toThrow('CONFIGURATION_INVALID');
    expect(() => readConfig({ ...valid(), TWILIO_MEDIA_STREAMS_TEST_NUMBER: '+15005550003' })).toThrow('CONFIGURATION_INVALID');
    expect(() => readConfig({ ...valid(), PROVIDER_MODE: 'twilio', VOICE_RUNTIME: 'mystery',
      TWILIO_PUBLIC_ORIGIN: 'https://voice.example', TWILIO_ACCOUNT_SID: `AC${'1'.repeat(32)}`,
      TWILIO_AUTH_TOKEN: '2'.repeat(32), TWILIO_VOICE_NUMBER: '+15005550001',
      TWILIO_TEST_CALLER_NUMBER: '+15005550002', ELEVENLABS_SIP_USERNAME: 'agent',
      ELEVENLABS_SIP_PASSWORD: 'fixture', ELEVENLABS_TOOLS_TOKEN: newToken() }))
      .toThrow('CONFIGURATION_INVALID');
  });

  it('accepts a complete loopback Telegram target and rejects partial ones', () => {
    const telegram = { TELEGRAM_BOT_TOKEN: '123456:TEST_TOKEN_VALUE', TELEGRAM_CHAT_ID: '-100123',
      TELEGRAM_API_URL: 'http://127.0.0.1:65535' };
    const config = readConfig({ ...valid(), ...telegram });
    expect(config.telegram).toEqual({ apiUrl: 'http://127.0.0.1:65535',
      botToken: '123456:TEST_TOKEN_VALUE', chatId: '-100123' });
    expect(Object.isFrozen(config.telegram)).toBe(true);
    expect(readConfig(valid()).telegram).toBeUndefined();
    for (const [key, value] of Object.entries(telegram)) {
      const partial: Record<string, string> = { ...telegram }; delete partial[key];
      expect(() => readConfig({ ...valid(), ...partial })).toThrow('CONFIGURATION_INVALID');
      expect(() => readConfig({ ...valid(), [key]: value, TELEGRAM_API_URL: 'https://api.telegram.org' }))
        .toThrow('CONFIGURATION_INVALID');
    }
  });

  it('rejects malformed Telegram secrets without echoing them', () => {
    const base = { ...valid(), TELEGRAM_CHAT_ID: '42', TELEGRAM_API_URL: 'http://127.0.0.1:65535' };
    try {
      readConfig({ ...base, TELEGRAM_BOT_TOKEN: 'PII SENTINEL' });
      expect.unreachable();
    } catch (error: unknown) {
      expect(String(error)).toContain('CONFIGURATION_INVALID');
      expect(String(error)).not.toContain('PII SENTINEL');
    }
    expect(() => readConfig({ ...base, TELEGRAM_BOT_TOKEN: 'token', TELEGRAM_CHAT_ID: 'not-a-chat' }))
      .toThrow('CONFIGURATION_INVALID');
  });

  it('rejects production before any secret validation, even if the object is forged', () => {
    expect(() => readConfig({ NODE_ENV: 'production' })).toThrow('PRODUCTION_NOT_SUPPORTED');
    expect(() => assertLocalRuntime('production', 'mock')).toThrow('PRODUCTION_NOT_SUPPORTED');
  });
});
