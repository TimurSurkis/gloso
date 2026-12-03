import type { AuthorizeOperation } from '../../calls/application/manage-operation.js';
import type { AuthorizeResult, OperationOutcomeInput, TrustedOperationContext } from '../../calls/domain/operation.js';
import type { SmsPort, SmsSendResult } from '../domain/sms-port.js';

const retryDelaysMs = [1_000, 3_000] as const;

export async function sendSmsWithRetry(sms: SmsPort, message: Parameters<SmsPort['send']>[0],
  authorization: AuthorizeOperation, trusted: TrustedOperationContext, ownerToken: string,
  initial: Extract<AuthorizeResult, { status: 'AUTHORIZED' }>,
  sleep: (ms: number) => Promise<void>): Promise<{ outcome: OperationOutcomeInput; ownerVersion: string }> {
  let current = initial;
  for (;;) {
    let result: SmsSendResult;
    try { result = await sms.send(message); }
    catch { result = { status: 'UNKNOWN' }; }

    const { operationId, ownerVersion, dispatchAttempt } = current;
    if (result.status === 'ACCEPTED') return { ownerVersion, outcome: { status: 'COMPLETED', resultCode: 'ACCEPTED_BY_PROVIDER' } };
    if (result.status === 'UNKNOWN') return { ownerVersion, outcome: { status: 'UNCERTAIN' } };
    if (result.status === 'REJECTED_PERMANENT_NO_ACCEPT')
      return { ownerVersion, outcome: { status: 'FAILED', resultCode: 'REJECTED_NO_EFFECT' } };

    const delay = retryDelaysMs[dispatchAttempt - 1];
    if (delay === undefined) return { ownerVersion, outcome: { status: 'FAILED', resultCode: 'NOT_SENT' } };
    await sleep(delay);
    const retry = await authorization.retrySms(trusted, {
      operationId, ownerToken, ownerVersion, dispatchAttempt, previousOutcome: result.status,
    });
    if (retry.status !== 'AUTHORIZED') return { ownerVersion, outcome: { status: 'FAILED', resultCode: 'NOT_SENT' } };
    current = retry;
  }
}
