import { z } from 'zod';
import { canonicalIntervals } from '../domain/schedule.js';
import { expectedVersionSchema, tenantIdSchema, tenantNameSchema } from './validation.js';

const interval = z.object({ start: z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/),
  end: z.string().regex(/^(?:(?:[01][0-9]|2[0-3]):[0-5][0-9]|24:00)$/) }).strict()
  .refine((value) => value.start < value.end);
const intervals = z.array(interval).max(8).transform((values, ctx) => {
  const normalized = canonicalIntervals(values);
  if (normalized === null) { ctx.addIssue({ code: 'custom', params: { safeCode: 'OVERLAP' } }); return z.NEVER; }
  return normalized;
});
const date = z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/).refine((value) => {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return value.slice(0, 4) !== '0000' && Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
});
export const scheduleInputSchema = z.object({ schema_version: z.literal(1), weekly: z.object({
  '1': intervals, '2': intervals, '3': intervals, '4': intervals, '5': intervals, '6': intervals, '7': intervals,
}).strict(), exceptions: z.array(z.object({ date, intervals }).strict()).max(1000).superRefine((values, ctx) => {
  if (new Set(values.map((value) => value.date)).size !== values.length) ctx.addIssue({ code: 'custom', params: { safeCode: 'DUPLICATE' } });
}).transform((values) => values.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0)) }).strict();
export const replaceScheduleSchema = z.object({ expected_config_version: expectedVersionSchema, schedule: scheduleInputSchema,
  minimum_lead_minutes: z.number().int().min(0).max(10080), horizon_days: z.number().int().min(1).max(365),
  slot_step_minutes: z.number().int().min(1).max(1440), buffer_minutes: z.number().int().min(0).max(1440), close_on_public_holidays: z.boolean() }).strict();
export const replaceServicesSchema = z.object({ expected_config_version: expectedVersionSchema, services: z.array(z.object({
  id: tenantIdSchema.nullable(), name: tenantNameSchema, duration_minutes: z.number().int().min(1).max(1440), enabled: z.boolean(),
}).strict()).max(200) }).strict().superRefine((value, ctx) => {
  const ids = new Set<string>();
  value.services.forEach((service, index) => {
    if (service.id === null) return;
    if (ids.has(service.id)) ctx.addIssue({ code: 'custom', path: ['services', index, 'id'], params: { safeCode: 'DUPLICATE' } });
    ids.add(service.id);
  });
});
export type ScheduleReplacement = Omit<z.infer<typeof replaceScheduleSchema>, 'expected_config_version'>;
export type ServiceWrite = z.infer<typeof replaceServicesSchema>['services'][number];
