import type { TechnicalAlertDelivery, TechnicalAlertPayload, TechnicalAlertPort }
  from '../modules/notifications/domain/technical-alert.js';
import { isAllowedTechnicalAlert } from '../modules/notifications/domain/technical-alert.js';

/**
 * R-06 Telegram adapter. The payload is exactly the four safe stored fields;
 * the renderer is fixed plain text with no Markdown, URL, contact, call id,
 * visit time or free-form content. Bot token/chat id live only in the local
 * secret/env store. The token appears in the provider URL by Telegram's own
 * contract and is never logged, stored or returned. No SDK retries/redirects:
 * one explicit send attempt per logical alert.
 */
export const TELEGRAM_TIMEOUT_MS = 10_000;

export function renderTechnicalAlert(payload: TechnicalAlertPayload): string {
  return ['Gloso technical alert', `tenant_id: ${payload.tenantId}`, `category: ${payload.category}`,
    `code: ${payload.code}`, `requires_review: ${payload.requiresReview ? 'true' : 'false'}`].join('\n');
}

export class TelegramTechnicalAlertPort implements TechnicalAlertPort {
  constructor(
    private readonly apiBaseUrl: string,
    private readonly botToken: string,
    private readonly chatId: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = TELEGRAM_TIMEOUT_MS,
  ) {}

  async send(payload: TechnicalAlertPayload): Promise<TechnicalAlertDelivery> {
    if (!isAllowedTechnicalAlert(payload)) return 'REJECTED';
    try {
      const response = await this.fetchImpl(`${this.apiBaseUrl}/bot${this.botToken}/sendMessage`, {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: this.chatId, text: renderTechnicalAlert(payload),
          disable_web_page_preview: true }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (response.status >= 200 && response.status < 300) {
        let accepted = false;
        try { accepted = (await response.json() as { ok?: unknown }).ok === true; } catch { accepted = false; }
        return accepted ? 'ACCEPTED' : 'UNKNOWN';
      }
      // A 4xx answer is an explicit refusal; 5xx/other is conservatively unknown.
      await response.body?.cancel();
      if (response.status >= 400 && response.status < 500) return 'REJECTED';
      return 'UNKNOWN';
    } catch { return 'UNKNOWN'; }
  }
}
