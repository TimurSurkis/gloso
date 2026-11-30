import type { ZodIssue } from 'zod';
import { TenantAdminError } from '../domain/tenant.js';

const fields = new Set(['id', 'display_name', 'mode', 'voice_phone', 'voice_profile_ref', 'agent_ref', 'agent_profile_ref',
  'calendar_ref', 'calendar_profile_ref', 'employee_phone', 'sms_profile_ref', 'max_ai_seconds', 'allowed_contact_countries',
  'expected_config_version', 'paused', 'changes', 'services', 'schedule', 'minimum_lead_minutes', 'horizon_days',
  'slot_step_minutes', 'buffer_minutes', 'close_on_public_holidays']);
export interface InvalidField { field: string; code: 'UNKNOWN_FIELDS' | 'INVALID_TYPE' | 'INVALID_FORMAT' | 'REQUIRED' | 'TOO_LONG' | 'OUT_OF_RANGE' | 'DUPLICATE' | 'OVERLAP' }
export class TenantInputError extends TenantAdminError {
  constructor(readonly invalidFields: readonly InvalidField[]) { super('INVALID_REQUEST'); }
}

/** Never return Zod messages, arbitrary key names, array indices or input values. */
export function inputError(issues: readonly ZodIssue[], fallback = '$'): TenantInputError {
  if (issues.some((issue) => issue.code === 'unrecognized_keys')) return new TenantInputError([{ field: '$', code: 'UNKNOWN_FIELDS' }]);
  const result: InvalidField[] = [];
  for (const issue of issues) {
    const first = issue.path[0]; const second = issue.path[1]; const tail = issue.path.at(-1);
    let field = typeof first === 'string' && fields.has(first) ? first : fallback;
    if (first === 'changes' && typeof second === 'string' && fields.has(second) && !['changes', 'services', 'schedule'].includes(second)) field = `changes.${second}`;
    if (first === 'services' && typeof tail === 'string' && ['id', 'name', 'duration_minutes', 'enabled'].includes(tail)) field = `services[].${tail}`;
    if (first === 'schedule' && second === 'schema_version') field = 'schedule.schema_version';
    if (first === 'schedule' && second === 'weekly') field = tail === 'start' || tail === 'end' ? `schedule.weekly[].${tail}` : 'schedule.weekly';
    if (first === 'schedule' && second === 'exceptions') field = tail === 'date' || tail === 'intervals' ? `schedule.exceptions[].${tail}` : 'schedule.exceptions';
    const custom = issue.code === 'custom' ? issue.params?.['safeCode'] : undefined;
    const code: InvalidField['code'] = custom === 'DUPLICATE' || custom === 'OVERLAP' ? custom : issue.code === 'invalid_type' ? 'INVALID_TYPE'
      : issue.code === 'too_big' ? 'OUT_OF_RANGE' : issue.code === 'too_small' ? 'OUT_OF_RANGE' : 'INVALID_FORMAT';
    if (!result.some((item) => item.field === field && item.code === code)) result.push({ field, code });
  }
  return new TenantInputError(result.slice(0, 32).length === 0 ? [{ field: fallback, code: 'INVALID_FORMAT' }] : result.slice(0, 32));
}
