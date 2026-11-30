/**
 * SmsPort (spec-backend-architecture §ports, spec-local-core-contracts §3).
 * Pure interface; no provider SDK. `send` gets the fixed staff recipient, sender
 * profile and a fully rendered body that lives in memory only; nothing is
 * persisted or logged. Result is a closed union; an unexplained answer or
 * timeout is `UNKNOWN`, never `REJECTED_*_NO_ACCEPT`. SMS failure never cancels
 * an already created calendar visit. No durable queue; confirmed-transient
 * retry is in-memory only in the application layer.
 */

export interface SmsMessage {
  /** Fixed staff recipient (E.164), from verified tenant config, never caller. */
  readonly recipient: string;
  readonly senderProfileRef: string;
  /** Rendered request text; memory only, never stored/logged/echoed. */
  readonly body: string;
}

export type SmsSendResult =
  /** Provider accepted; short-lived message reference if any (never persisted). */
  | { readonly status: 'ACCEPTED' }
  /** Provider proved no acceptance; safe to retry in memory (bounded). */
  | { readonly status: 'REJECTED_TRANSIENT_NO_ACCEPT' }
  /** Provider proved no acceptance and will not accept; no retry. */
  | { readonly status: 'REJECTED_PERMANENT_NO_ACCEPT' }
  /** Timeout/unexplained answer: never blindly retried. */
  | { readonly status: 'UNKNOWN' };

export interface SmsPort {
  send(message: SmsMessage): Promise<SmsSendResult>;
}
