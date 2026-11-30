import { parsePhoneNumberFromString, getCountries } from 'libphonenumber-js/max';
import { z } from 'zod';
import { TenantAdminError } from '../domain/tenant.js';
import type { TenantSettings, TenantChanges } from '../domain/tenant.js';
import { inputError } from './input-error.js';

export const tenantIdSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
export const expectedVersionSchema = z.string().regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((value) => /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n);
const profileSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const string = (max: number) => z.string().transform((s) => s.trim()).refine((s) => [...s].length >= 1
  && [...s].length <= max && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(s));
export const tenantNameSchema = string(160);
const phoneSchema = string(32).transform((value, ctx) => {
  const phone = value.startsWith('+') || /^[0-9]{9}$/.test(value)
    ? parsePhoneNumberFromString(value, { defaultCountry: 'PL', extract: false }) : undefined;
  if (phone === undefined || !phone.isValid() || phone.ext !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'INVALID_REQUEST' }); return z.NEVER;
  }
  return phone.number;
});
const countries = new Set<string>(getCountries());
const countriesSchema = z.array(z.string().refine((value) => countries.has(value))).min(1).max(249)
  .refine((values) => new Set(values).size === values.length).transform((values) => values.sort()).nullable();

/** Server-owned profile names only; credentials/principals are not supplied by Admin JSON. */
export interface TenantProfileAllowlist { voice: readonly string[]; agent: readonly string[]; calendar: readonly string[]; sms: readonly string[] }

function settingsShape(allowlist: TenantProfileAllowlist) {
  const allowed = (values: readonly string[]) => {
    const snapshot = new Set(values);
    if ([...snapshot].some((value) => !profileSchema.safeParse(value).success)) throw new TenantAdminError('DEPENDENCY_UNAVAILABLE');
    return profileSchema.refine((value) => snapshot.has(value)).nullable();
  };
  return z.object({ display_name: tenantNameSchema, mode: z.enum(['CALENDAR', 'RELAY']),
    voice_phone: phoneSchema.nullable().optional(), voice_profile_ref: allowed(allowlist.voice).optional(),
    agent_ref: string(200).nullable().optional(), agent_profile_ref: allowed(allowlist.agent).optional(),
    calendar_ref: string(1024).refine((value) => value !== 'primary' && !value.includes('://')).nullable().optional(),
    calendar_profile_ref: allowed(allowlist.calendar).optional(), employee_phone: phoneSchema.nullable().optional(),
    sms_profile_ref: allowed(allowlist.sms).optional(), max_ai_seconds: z.number().int().min(1).max(3600).optional(),
    allowed_contact_countries: countriesSchema.optional(),
  }).strict();
}
function validPairs(value: Partial<Record<'voice_phone' | 'voice_profile_ref' | 'agent_ref' | 'agent_profile_ref' | 'calendar_ref' | 'calendar_profile_ref', unknown>>): boolean {
  for (const [id, profile] of [['voice_phone', 'voice_profile_ref'], ['agent_ref', 'agent_profile_ref'],
    ['calendar_ref', 'calendar_profile_ref']] as const) {
    if ((value[id] === undefined) !== (value[profile] === undefined) || (value[id] === null) !== (value[profile] === null)) return false;
  }
  return true;
}

export function createTenantParser(allowlist: TenantProfileAllowlist): (input: unknown) => TenantSettings {
  const shape = settingsShape(allowlist).refine(validPairs);
  return (input) => {
    const result = shape.safeParse(input);
    if (!result.success) throw inputError(result.error.issues);
    const v = result.data;
    return { displayName: v.display_name, mode: v.mode, voicePhone: v.voice_phone ?? null, voiceProfileRef: v.voice_profile_ref ?? null,
      agentRef: v.agent_ref ?? null, agentProfileRef: v.agent_profile_ref ?? null, calendarRef: v.calendar_ref ?? null,
      calendarProfileRef: v.calendar_profile_ref ?? null, employeePhone: v.employee_phone ?? null, smsProfileRef: v.sms_profile_ref ?? null,
      maxAiSeconds: v.max_ai_seconds ?? 180, allowedContactCountries: v.allowed_contact_countries ?? null };
  };
}

export function patchTenantParser(allowlist: TenantProfileAllowlist) {
  const shape = z.object({ expected_config_version: expectedVersionSchema,
    changes: settingsShape(allowlist).partial().refine(validPairs).refine((value) => Object.values(value).some((field) => field !== undefined)) }).strict();
  return (input: unknown): { expectedVersion: string; changes: TenantChanges } => {
    const result = shape.safeParse(input);
    if (!result.success) throw inputError(result.error.issues);
    const v = result.data.changes;
    return { expectedVersion: result.data.expected_config_version, changes: {
      ...(v.display_name === undefined ? {} : { displayName: v.display_name }), ...(v.mode === undefined ? {} : { mode: v.mode }),
      ...(v.voice_phone === undefined ? {} : { voicePhone: v.voice_phone }), ...(v.voice_profile_ref === undefined ? {} : { voiceProfileRef: v.voice_profile_ref }),
      ...(v.agent_ref === undefined ? {} : { agentRef: v.agent_ref }), ...(v.agent_profile_ref === undefined ? {} : { agentProfileRef: v.agent_profile_ref }),
      ...(v.calendar_ref === undefined ? {} : { calendarRef: v.calendar_ref }), ...(v.calendar_profile_ref === undefined ? {} : { calendarProfileRef: v.calendar_profile_ref }),
      ...(v.employee_phone === undefined ? {} : { employeePhone: v.employee_phone }), ...(v.sms_profile_ref === undefined ? {} : { smsProfileRef: v.sms_profile_ref }),
      ...(v.max_ai_seconds === undefined ? {} : { maxAiSeconds: v.max_ai_seconds }),
      ...(v.allowed_contact_countries === undefined ? {} : { allowedContactCountries: v.allowed_contact_countries }),
    } };
  };
}
