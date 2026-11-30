import type { SmsMessage, SmsPort, SmsSendResult } from '../modules/relay/domain/sms-port.js';

/** HTTP adapter to an SmsPort-conformant provider. Conservative UNKNOWN on
 * timeout/abort/unexplained/incomplete answer; no retry here; no PII in
 * errors/logs. In-memory bounded retry is the application layer's job. */
export const SMS_TIMEOUT_MS = 10_000;

export class HttpSmsPort implements SmsPort {
  constructor(private readonly baseUrl: string, private readonly fetchImpl: typeof fetch = fetch) {}

  async send(message: SmsMessage): Promise<SmsSendResult> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/sms`, { method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ profileRef: message.senderProfileRef, recipient: message.recipient, body: message.body }),
        signal: AbortSignal.timeout(SMS_TIMEOUT_MS) });
      if (!res.ok) return { status: 'UNKNOWN' };
      const json = await res.json() as { status?: unknown };
      const status = json.status;
      if (status === 'ACCEPTED' || status === 'REJECTED_TRANSIENT_NO_ACCEPT'
        || status === 'REJECTED_PERMANENT_NO_ACCEPT' || status === 'UNKNOWN') return { status };
      return { status: 'UNKNOWN' };
    } catch { return { status: 'UNKNOWN' }; }
  }
}
