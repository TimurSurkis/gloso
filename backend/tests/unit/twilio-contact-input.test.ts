import { describe, expect, it, vi } from 'vitest';
import { TwilioContactInput } from '../../src/infrastructure/twilio-contact-input.js';

const call = { tenantId: 'tenant', callId: 'call' };
const streamSid = 'MZcontact';
const callerPhone = '+12025550190'; // Reserved fictional number.

function keypad(contact: TwilioContactInput) {
  let sequence = 0;
  return (keys: string) => {
    let result;
    for (const digit of keys) {
      result = contact.receive({ event: 'dtmf', streamSid, sequenceNumber: String(++sequence),
        dtmf: { track: 'inbound_track', digit } });
    }
    return result;
  };
}

describe('Twilio contact input', () => {
  it.each([null, 'anonymous', 'unknown', '+48000000000'])('requests keypad entry for Caller ID %s', (from) => {
    const contact = new TwilioContactInput({ call, streamSid, from, allowedCountries: null });
    expect(contact.state).toBe('ENTER_CONTACT');
    expect(contact.confirmCallerId()).toBe('ENTER_CONTACT');
  });

  it('validates country policy, supports international entry and clears invalid attempts', async () => {
    const contact = new TwilioContactInput({ call, streamSid, from: callerPhone, allowedCountries: ['GB'] });
    const press = keypad(contact);
    expect(contact.state).toBe('ENTER_CONTACT');
    expect(press('0012025550190#')).toBe('INVALID_CONTACT');
    expect(press('00442079460901')).toBe('ENTER_CONTACT'); // Reserved Ofcom drama number.
    const dispatch = vi.fn(async () => 'OK');
    expect(await contact.submit({}, dispatch)).toEqual({ status: 'CONTACT_REQUIRED' });
    expect(dispatch).not.toHaveBeenCalled();
    expect(press('#')).toBe('CONTACT_READY');
    await contact.submit({}, dispatch);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(call, { contact_phone: '+442079460901' });
  });

  it('rejects overflow and supports clearing the keypad without accepting a prefix', async () => {
    const contact = new TwilioContactInput({ call, streamSid, from: null, allowedCountries: null });
    const press = keypad(contact);
    expect(press('0012025550190123456#')).toBe('INVALID_CONTACT');
    expect(press('12*0012025550190#')).toBe('CONTACT_READY');
    const dispatch = vi.fn(async () => 'OK');
    expect(contact.enterOtherContact()).toBe('ENTER_CONTACT');
    expect(await contact.submit({}, dispatch)).toEqual({ status: 'CONTACT_REQUIRED' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('ignores keys outside the active contact step and rejects foreign and duplicate events', async () => {
    const contact = new TwilioContactInput({ call, streamSid, from: callerPhone, allowedCountries: null });
    const event = { event: 'dtmf', streamSid, sequenceNumber: '1', dtmf: { track: 'inbound_track', digit: '9' } };
    expect(contact.receive(event)).toBe('IGNORED');
    expect(contact.enterOtherContact()).toBe('ENTER_CONTACT');
    expect(contact.receive(event)).toBe('IGNORED');
    expect(contact.receive({ ...event, streamSid: 'MZother', sequenceNumber: '99' })).toBe('IGNORED');
    expect(contact.receive({ ...event, sequenceNumber: '99', dtmf: { ...event.dtmf, track: 'outbound_track' } }))
      .toBe('IGNORED');
    let result;
    for (const [index, digit] of [...'0012025550191#'].entries()) {
      const current = { ...event, sequenceNumber: String(index + 2), dtmf: { ...event.dtmf, digit } };
      result = contact.receive(current);
      expect(contact.receive(current)).toBe('IGNORED');
    }
    expect(result).toBe('CONTACT_READY');
    expect(JSON.stringify(contact)).not.toContain('202555');
    contact.close();
    expect(contact.state).toBe('CLOSED');
    expect(contact.enterOtherContact()).toBe('CLOSED');
    const dispatch = vi.fn(async () => 'OK');
    expect(await contact.submit({}, dispatch)).toEqual({ status: 'CONTACT_REQUIRED' });
    expect(dispatch).not.toHaveBeenCalled();
  });
});
