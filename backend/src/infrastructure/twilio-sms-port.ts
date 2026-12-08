import type { TwilioSmsConfig } from '../config.js';
import type { SmsMessage, SmsPort, SmsSendResult } from '../modules/relay/domain/sms-port.js';

export const twilioSmsProfile = 'twilio-sms-ie1';
// Leave room for the workflow's two bounded backoffs within the tool response budget.
const SEND_TIMEOUT_MS = 5_000;
const acceptedStatuses = new Set(['accepted', 'queued', 'sending', 'sent', 'delivered']);
// Invalid destination, invalid sender, opted-out recipient, disabled geography.
const permanentRejections = new Set([21211, 21606, 21610, 21408]);

/** Staging injection: let the adapter's own timeout abort without any network I/O. */
export const stagingSmsTimeoutFetch: typeof fetch = async (_url, init) => {
  const signal = init?.signal;
  if (!signal) throw new Error('STAGING_SMS_TIMEOUT_SIGNAL_MISSING');
  signal.throwIfAborted();
  return new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
};

export class TwilioSmsPort implements SmsPort {
  private readonly url: string;
  private readonly authorization: string;

  constructor(private readonly accountSid: string, private readonly config: Readonly<TwilioSmsConfig>,
    private readonly request: typeof fetch = fetch) {
    this.url = `https://api.dublin.ie1.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`;
    this.authorization = `Basic ${Buffer.from(`${config.TWILIO_API_KEY_SID}:${config.TWILIO_API_KEY_SECRET}`).toString('base64')}`;
  }

  async send({ recipient, senderProfileRef, body }: SmsMessage): Promise<SmsSendResult> {
    if (senderProfileRef !== twilioSmsProfile || recipient !== this.config.TWILIO_SMS_TEST_RECIPIENT) {
      return { status: 'REJECTED_PERMANENT_NO_ACCEPT' };
    }
    try {
      const response = await this.request(this.url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        headers: { authorization: this.authorization },
        body: new URLSearchParams({
          To: recipient, MessagingServiceSid: this.config.TWILIO_MESSAGING_SERVICE_SID, Body: body,
          SmartEncoded: 'false', ContentRetention: 'discard', AddressRetention: 'obfuscate',
        }),
      });
      const result = await response.json() as { sid?: unknown; status?: unknown; account_sid?: unknown;
        messaging_service_sid?: unknown; code?: unknown };
      if (response.status === 201 && typeof result.sid === 'string' && /^SM[0-9a-f]{32}$/i.test(result.sid)
        && result.account_sid === this.accountSid && result.messaging_service_sid === this.config.TWILIO_MESSAGING_SERVICE_SID
        && typeof result.status === 'string' && acceptedStatuses.has(result.status)) {
        return { status: 'ACCEPTED' };
      }
      if (response.status === 429 && result.code === 20429) return { status: 'REJECTED_TRANSIENT_NO_ACCEPT' };
      if (response.status === 400 && typeof result.code === 'number' && permanentRejections.has(result.code)) {
        return { status: 'REJECTED_PERMANENT_NO_ACCEPT' };
      }
    } catch { /* An unproven outcome is never retried. */ }
    return { status: 'UNKNOWN' };
  }
}
