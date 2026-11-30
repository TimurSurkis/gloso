import { z } from 'zod';
import { getCountries, parsePhoneNumberFromString } from 'libphonenumber-js/max';
import { tenantIdSchema, expectedVersionSchema } from './validation.js';
import { inputError } from './input-error.js';

const text = (max: number) => z.string().refine((value) => value === value.trim() && [...value].length >= 1
  && [...value].length <= max && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value));
const profile = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/).nullable();
const phone = z.string().regex(/^[+][1-9][0-9]{1,14}$/).refine((value) => {
  const parsed = parsePhoneNumberFromString(value, { extract: false });
  return parsed !== undefined && parsed.isValid() && parsed.ext === undefined && parsed.number === value;
}).nullable();
const countries = new Set<string>(getCountries());
const countryList = z.array(z.string().refine((value) => countries.has(value))).min(1).max(249)
  .refine((values) => values.every((value, index) => index === 0 || values[index - 1]! < value)).nullable();
const instant = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/)
  .refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const interval = z.object({ start: z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/),
  end: z.string().regex(/^(?:(?:[01][0-9]|2[0-3]):[0-5][0-9]|24:00)$/) }).strict().refine((value) => value.start < value.end);
const intervals = z.array(interval).max(8).refine((values) => values.every((value, index) => index === 0 || values[index - 1]!.end < value.start));
const date = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/).refine((value) => {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return value.slice(0, 4) !== '0000' && Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
});
export const scheduleViewSchema = z.object({ schema_version: z.literal(1), weekly: z.object({
  '1': intervals, '2': intervals, '3': intervals, '4': intervals, '5': intervals, '6': intervals, '7': intervals,
}).strict(), exceptions: z.array(z.object({ date, intervals }).strict()).max(1000)
  .refine((values) => values.every((value, index) => index === 0 || values[index - 1]!.date < value.date)) }).strict();

export const tenantViewSchema = z.object({ tenant_id: tenantIdSchema, config_version: expectedVersionSchema,
  lifecycle: z.enum(['CONFIGURED', 'OFFBOARDING']), config: z.object({ display_name: text(160), mode: z.enum(['CALENDAR', 'RELAY']),
    admission_paused: z.boolean(), timezone: z.literal('Europe/Warsaw'), voice_phone: phone, voice_profile_ref: profile,
    agent_ref: text(200).nullable(), agent_profile_ref: profile, calendar_ref: text(1024).nullable(), calendar_profile_ref: profile,
    employee_phone: phone, sms_profile_ref: profile, max_ai_seconds: z.number().int().min(1).max(3600),
    allowed_contact_countries: countryList,
    minimum_lead_minutes: z.number().int().min(0).max(10080), horizon_days: z.number().int().min(1).max(365),
    slot_step_minutes: z.number().int().min(1).max(1440), buffer_minutes: z.number().int().min(0).max(1440),
    close_on_public_holidays: z.boolean(), schedule: scheduleViewSchema,
  }).strict(), services: z.array(z.object({ id: tenantIdSchema, name: text(160), duration_minutes: z.number().int().min(1).max(1440), enabled: z.boolean() }).strict()).max(200),
  created_at: instant, updated_at: instant, offboarded_at: instant.nullable(), erase_after: instant.nullable() }).strict();
export type TenantView = z.infer<typeof tenantViewSchema>;
export interface TenantViewRepository { read(tenantId: string): Promise<TenantView> }
export class ReadTenant {
  constructor(private readonly repository: TenantViewRepository) {}
  execute(id: unknown): Promise<TenantView> {
    const result = tenantIdSchema.safeParse(id);
    if (!result.success) throw inputError(result.error.issues, 'id');
    return this.repository.read(result.data);
  }
}
