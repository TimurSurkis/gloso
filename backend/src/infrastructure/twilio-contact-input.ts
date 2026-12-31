import { z } from 'zod';
import { contactCountryAllowed, normalizeContactPhone } from '../modules/calls/application/tool-phone.js';
import type { CallContext } from '../modules/calls/domain/call-context.js';
import { ToolRequestInvalid } from '../modules/calls/domain/tool-request.js';

export const twilioInboundDtmf = z.object({
  track: z.enum(['inbound', 'inbound_track']),
  digit: z.string().regex(/^[0-9*#]$/),
});

const dtmfMessage = z.object({
  event: z.literal('dtmf'),
  streamSid: z.string(),
  sequenceNumber: z.string().regex(/^[1-9]\d{0,14}$/).transform(Number),
  dtmf: twilioInboundDtmf,
});

type ContactState = 'CONFIRM_CALLER_ID' | 'ENTER_CONTACT' | 'CONTACT_READY' | 'CLOSED';
type TrustedCall = Pick<CallContext, 'tenantId' | 'callId'>;

function validContact(raw: string, countries: readonly string[] | null): string | null {
  try {
    const phone = normalizeContactPhone(raw);
    return contactCountryAllowed(phone, countries) ? phone : null;
  } catch (error) {
    if (error instanceof ToolRequestInvalid) return null;
    throw error;
  }
}

/**
 * One contact step on the already authenticated and bound Media Streams socket.
 * The owner supplies `from` from the verified inbound webhook for that call
 * and calls close on stop, socket loss or call expiry. The dialogue only sees statuses.
 */
export class TwilioContactInput {
  readonly #streamSid: string;
  readonly #call: TrustedCall;
  readonly #countries: readonly string[] | null;
  #callerPhone: string | null;
  #contactPhone: string | null = null;
  #digits = '';
  #overflow = false;
  #lastSequence = 0;
  #state: ContactState;

  constructor(input: {
    readonly call: TrustedCall;
    readonly streamSid: string;
    readonly from: string | null;
    readonly allowedCountries: readonly string[] | null;
  }) {
    this.#call = { tenantId: input.call.tenantId, callId: input.call.callId };
    this.#streamSid = input.streamSid;
    this.#countries = input.allowedCountries === null ? null : [...input.allowedCountries];
    this.#callerPhone = input.from !== null && /^\+[1-9]\d{1,14}$/.test(input.from)
      ? validContact(input.from, this.#countries) : null;
    this.#state = this.#callerPhone === null ? 'ENTER_CONTACT' : 'CONFIRM_CALLER_ID';
  }

  get state(): ContactState { return this.#state; }

  confirmCallerId(): ContactState {
    if (this.#state === 'CONFIRM_CALLER_ID') {
      this.#contactPhone = this.#callerPhone;
      this.#callerPhone = null;
      this.#state = 'CONTACT_READY';
    }
    return this.#state;
  }

  enterOtherContact(): ContactState {
    if (this.#state !== 'CLOSED') {
      this.#clearValues();
      this.#state = 'ENTER_CONTACT';
    }
    return this.#state;
  }

  receive(message: unknown): ContactState | 'INVALID_CONTACT' | 'IGNORED' {
    if (this.#state === 'CLOSED') return 'IGNORED';
    const parsed = dtmfMessage.safeParse(message);
    if (!parsed.success || parsed.data.streamSid !== this.#streamSid
      || parsed.data.sequenceNumber <= this.#lastSequence) return 'IGNORED';
    this.#lastSequence = parsed.data.sequenceNumber;
    if (this.#state !== 'ENTER_CONTACT') return 'IGNORED';

    const { digit } = parsed.data.dtmf;
    if (digit === '#') {
      const phone = this.#overflow ? null : this.#readKeypadPhone();
      this.#clearKeypad();
      if (phone === null) return 'INVALID_CONTACT';
      this.#contactPhone = phone;
      this.#state = 'CONTACT_READY';
    } else if (digit === '*') {
      this.#clearKeypad();
    } else if (this.#digits.length < 17) {
      this.#digits += digit;
    } else {
      this.#overflow = true;
    }
    return this.#state;
  }

  /**
   * Hand the contact directly to the server-side Calendar or Relay action.
   * The action still validates all other fields and checks current call/tenant state.
   */
  async submit<Result>(request: Readonly<Record<string, unknown>>,
    dispatch: (call: TrustedCall, request: Record<string, unknown>) => Promise<Result>,
  ): Promise<{ status: 'CONTACT_REQUIRED' } | { status: 'SUBMITTED'; result: Result }> {
    if (this.#contactPhone === null) return { status: 'CONTACT_REQUIRED' };
    const result = await dispatch(this.#call, { ...request, contact_phone: this.#contactPhone });
    return { status: 'SUBMITTED', result };
  }

  close(): void {
    this.#clearValues();
    this.#state = 'CLOSED';
  }

  #readKeypadPhone(): string | null {
    if (/^00[1-9]\d{1,14}$/.test(this.#digits)) return validContact(`+${this.#digits.slice(2)}`, this.#countries);
    if (/^\d{9}$/.test(this.#digits)) return validContact(`+48${this.#digits}`, this.#countries);
    return null;
  }

  #clearKeypad(): void {
    this.#digits = '';
    this.#overflow = false;
  }

  #clearValues(): void {
    this.#clearKeypad();
    this.#callerPhone = null;
    this.#contactPhone = null;
  }
}
