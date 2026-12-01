import type { SmsMessage, SmsPort, SmsSendResult } from '../modules/relay/domain/sms-port.js';

/** No live SMS provider configured. Fail-closed `UNKNOWN`; never a silent
 * ACCEPTED and never a blind retry. SMS failure never cancels a booking. */
export class UnavailableSmsPort implements SmsPort {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async send(_message: SmsMessage): Promise<SmsSendResult> { return { status: 'UNKNOWN' }; }
}
