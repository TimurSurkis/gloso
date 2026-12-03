import { parsePhoneNumberFromString } from 'libphonenumber-js/max';
import { ToolRequestInvalid } from '../domain/tool-request.js';

/**
 * Contact-phone handling (D-019). Application layer (libphonenumber not a
 * domain dependency). Any valid international E.164 accepted; a local 9-digit
 * number normalizes with default country PL (+48); an explicit contact is
 * never silently replaced with Caller ID. No raw contact is stored/logged.
 */

/** Normalized E.164 or throw INVALID_FORMAT. */
export function normalizeContactPhone(raw: string): string {
  const value = raw.trim();
  if (value === '') throw new ToolRequestInvalid('contact_phone', 'REQUIRED');
  const parsed = parsePhoneNumberFromString(value, { defaultCountry: 'PL', extract: false });
  if (parsed === undefined || parsed.ext !== undefined || !parsed.isValid())
    throw new ToolRequestInvalid('contact_phone', 'INVALID_FORMAT');
  return parsed.number;
}

/** Contact country allowlist (D-019): allowedContactCountries=null => any. */
export function contactCountryAllowed(e164: string, allowed: readonly string[] | null): boolean {
  if (allowed === null) return true;
  const country = parsePhoneNumberFromString(e164)?.country;
  return country !== undefined && allowed.includes(country);
}
