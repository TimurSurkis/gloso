import { z } from 'zod';
import { tenantIdSchema } from '../../modules/tenants/application/validation.js';
import { TenantAdminError } from '../../modules/tenants/domain/tenant.js';
import { TenantInputError, inputError } from '../../modules/tenants/application/input-error.js';

export type AdminResource = 'operations' | 'audits';
export const cursorTokenSchema = z.string().min(1).max(2048).regex(/^[a-z][a-z0-9_-]{0,63}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
export const utcInstantSchema = z.string().refine((value) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const hour = z.string().refine((value) => /^\d{4}-\d\d-\d\dT\d\d:00:00Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().replace('.000Z', 'Z') === value);
export const operationSchema = z.object({ operation_id: tenantIdSchema, kind: z.enum(['BOOKING', 'RELAY_SMS', 'BOOKING_SMS']),
  status: z.enum(['PENDING', 'COMPLETED', 'FAILED', 'UNCERTAIN']), result_code: z.enum(['BOOKED', 'ACCEPTED_BY_PROVIDER',
    'PENDING_VERIFICATION', 'SLOT_CONFLICT', 'STALE_SLOT', 'CALENDAR_UNAVAILABLE_BEFORE_CREATE', 'REJECTED_NO_EFFECT', 'NOT_SENT']).nullable(),
  parent_operation_id: tenantIdSchema.nullable(), expires_at: utcInstantSchema }).strict().refine((value) => {
  if ((value.kind === 'BOOKING_SMS') !== (value.parent_operation_id !== null)) return false;
  const codes = value.status === 'COMPLETED' ? [value.kind === 'BOOKING' ? 'BOOKED' : 'ACCEPTED_BY_PROVIDER']
    : value.status !== 'FAILED' ? [null, 'PENDING_VERIFICATION'] : value.kind === 'BOOKING'
      ? [null, 'SLOT_CONFLICT', 'STALE_SLOT', 'CALENDAR_UNAVAILABLE_BEFORE_CREATE', 'REJECTED_NO_EFFECT'] : [null, 'REJECTED_NO_EFFECT', 'NOT_SENT'];
  return codes.includes(value.result_code);
});
export const auditProjectionSchema = z.object({ audit_id: tenantIdSchema, hour_start: hour,
  charged_minutes: z.number().int().min(0).max(2_147_483_647).nullable(),
  outcome: z.enum(['BOOKING_CREATED', 'RELAY_SENT', 'ERROR']).nullable(), expires_at: hour }).strict()
  .refine((value) => Date.parse(value.expires_at) - Date.parse(value.hour_start) === 720 * 3_600_000);
export const operationPageSchema = z.object({ items: z.array(operationSchema).max(100), next_cursor: cursorTokenSchema.nullable() }).strict();
export const auditPageSchema = z.object({ items: z.array(auditProjectionSchema).max(100), next_cursor: cursorTokenSchema.nullable() }).strict();
export type OperationProjection = z.infer<typeof operationSchema>;
export type AuditProjection = z.infer<typeof auditProjectionSchema>;
export interface ListInput { readonly limit: number; readonly cursor: string | null }
export interface AdminRecordsRepository {
  operations(tenantId: string, input: ListInput): Promise<z.infer<typeof operationPageSchema>>;
  audits(tenantId: string, input: ListInput): Promise<z.infer<typeof auditPageSchema>>;
}
export interface CursorScope { readonly resource: AdminResource; readonly tenantId: string; readonly limit: number }
export interface AdminCursor {
  verify(token: string, scope: CursorScope, now: Date): string;
  issue(scope: CursorScope, lastId: string, now: Date, rowExpiry: Date): string;
}
export class ReadAdminRecords {
  constructor(private readonly repository: AdminRecordsRepository) {}
  async execute(resource: AdminResource, id: unknown, query: unknown): Promise<unknown> {
    const parsed = tenantIdSchema.safeParse(id);
    if (!parsed.success) throw inputError(parsed.error.issues, 'id');
    const shape = z.object({ limit: z.string().regex(/^(?:[1-9]|[1-9][0-9]|100)$/).optional(), cursor: z.unknown().optional() }).strict().safeParse(query);
    if (!shape.success) throw new TenantInputError([{ field: 'query', code: 'INVALID_FORMAT' }]);
    if (shape.data.cursor !== undefined && !cursorTokenSchema.safeParse(shape.data.cursor).success) throw new TenantAdminError('INVALID_CURSOR');
    const input = { limit: Number(shape.data.limit ?? '50'), cursor: (shape.data.cursor as string | undefined) ?? null };
    return this.repository[resource](parsed.data, input);
  }
}
