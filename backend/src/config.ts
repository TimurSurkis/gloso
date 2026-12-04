import { z } from 'zod';

const token = z.string().regex(/^[0-9a-f]{64}$/);
const mockProviderUrl = z.string().regex(/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/)
  .refine((value) => Number(value.slice('http://127.0.0.1:'.length)) <= 65_535);
const telegramBotToken = z.string().max(256).regex(/^[0-9]+:[A-Za-z0-9_-]+$/);
const telegramChatId = z.string().regex(/^-?[0-9]{1,20}$/);
const environmentSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PROVIDER_MODE: z.literal('mock'),
  HTTP_HOST: z.literal('127.0.0.1').default('127.0.0.1'),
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

export class ConfigurationError extends Error {
  constructor(readonly code: 'CONFIGURATION_INVALID' | 'PRODUCTION_NOT_SUPPORTED') {
    super(code);
    this.name = 'ConfigurationError';
  }
}

export interface RuntimeConfig {
  readonly environment: 'development' | 'test' | 'production';
  readonly providerMode: 'mock';
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly adminTokens: readonly string[];
  /** Local external mock control plane; absent means a fail-closed Calendar. */
  readonly mockProviderUrl?: string;
  readonly mockCallEventsToken?: string;
  /** Local R-06 Telegram delivery target; absent disables the alert worker. */
  readonly telegram?: {
    readonly apiUrl: string;
    readonly botToken: string;
    readonly chatId: string;
  };
}

export function assertLocalRuntime(environment: string, providerMode: string): void {
  if (environment === 'production') throw new ConfigurationError('PRODUCTION_NOT_SUPPORTED');
  if (!['development', 'test'].includes(environment) || providerMode !== 'mock') {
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
  if (value.ADMIN_API_TOKEN === value.ADMIN_API_PREVIOUS_TOKEN) {
    throw new ConfigurationError('CONFIGURATION_INVALID');
  }
  const adminTokens = [value.ADMIN_API_TOKEN];
  if (value.ADMIN_API_PREVIOUS_TOKEN !== undefined) adminTokens.push(value.ADMIN_API_PREVIOUS_TOKEN);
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
    host: value.HTTP_HOST,
    port: value.HTTP_PORT,
    adminTokens: Object.freeze(adminTokens),
    ...(value.MOCK_PROVIDER_URL === undefined ? {} : { mockProviderUrl: value.MOCK_PROVIDER_URL }),
    ...(mockCallEventsToken === undefined ? {} : { mockCallEventsToken }),
    ...(telegram === undefined ? {} : { telegram }),
  });
}
