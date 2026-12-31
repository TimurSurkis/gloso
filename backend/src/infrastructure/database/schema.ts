import { sql } from 'drizzle-orm';
import {
  bigint, boolean, check, customType, foreignKey, index, integer, jsonb,
  pgTable, smallint, text, timestamp, unique, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core';
import type { PgTableExtraConfigValue } from 'drizzle-orm/pg-core';

// Infrastructure only. Domain/application code must not import ORM tables.
const bytes = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });
const instant = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const version = (name: string) => bigint(name, { mode: 'bigint' }).notNull().default(sql`0`);

export const tenants = pgTable('tenants', { id: uuid('id').primaryKey() });

export const tenantConfig = pgTable('tenant_config', {
  tenantId: uuid('tenant_id').primaryKey().references(() => tenants.id, { onDelete: 'restrict' }),
  lifecycle: text('lifecycle').notNull().default('CONFIGURED'),
  configVersion: version('config_version'),
  displayName: text('display_name').notNull(),
  mode: text('mode').notNull(),
  admissionPaused: boolean('admission_paused').notNull().default(false),
  timezone: text('timezone').notNull().default('Europe/Warsaw'),
  voicePhone: text('voice_phone'),
  voiceProfileRef: text('voice_profile_ref'),
  agentRef: text('agent_ref'),
  agentProfileRef: text('agent_profile_ref'),
  calendarRef: text('calendar_ref'),
  calendarProfileRef: text('calendar_profile_ref'),
  employeePhone: text('employee_phone'),
  smsProfileRef: text('sms_profile_ref'),
  maxAiSeconds: integer('max_ai_seconds').notNull().default(180),
  minimumLeadMinutes: integer('minimum_lead_minutes').notNull().default(60),
  horizonDays: integer('horizon_days').notNull().default(14),
  slotStepMinutes: integer('slot_step_minutes').notNull().default(30),
  bufferMinutes: integer('buffer_minutes').notNull().default(0),
  closeOnPublicHolidays: boolean('close_on_public_holidays').notNull().default(true),
  allowedContactCountries: text('allowed_contact_countries').array(),
  schedule: jsonb('schedule').notNull(),
  createdAt: instant('created_at').notNull(),
  updatedAt: instant('updated_at').notNull(),
  offboardedAt: instant('offboarded_at'),
  eraseAfter: instant('erase_after'),
}, (t) => [
  check('tenant_lifecycle', sql`${t.lifecycle} IN ('CONFIGURED', 'OFFBOARDING')`),
  check('tenant_config_version', sql`${t.configVersion} >= 0`),
  check('tenant_display_name', sql`char_length(btrim(${t.displayName})) BETWEEN 1 AND 160`),
  check('tenant_mode', sql`${t.mode} IN ('CALENDAR', 'RELAY')`),
  check('tenant_timezone', sql`${t.timezone} = 'Europe/Warsaw'`),
  check('tenant_voice_phone', sql`${t.voicePhone} ~ '^[+][1-9][0-9]{1,14}$'`),
  check('tenant_voice_profile', sql`${t.voiceProfileRef} ~ '^[a-z][a-z0-9_-]{0,63}$'`),
  check('tenant_agent_ref', sql`char_length(btrim(${t.agentRef})) BETWEEN 1 AND 200`),
  check('tenant_agent_profile', sql`${t.agentProfileRef} ~ '^[a-z][a-z0-9_-]{0,63}$'`),
  check('tenant_calendar_ref', sql`char_length(btrim(${t.calendarRef})) BETWEEN 1 AND 1024 AND ${t.calendarRef} <> 'primary'`),
  check('tenant_calendar_profile', sql`${t.calendarProfileRef} ~ '^[a-z][a-z0-9_-]{0,63}$'`),
  check('tenant_employee_phone', sql`${t.employeePhone} ~ '^[+][1-9][0-9]{1,14}$'`),
  check('tenant_sms_profile', sql`${t.smsProfileRef} ~ '^[a-z][a-z0-9_-]{0,63}$'`),
  check('tenant_ai_limit', sql`${t.maxAiSeconds} BETWEEN 1 AND 3600`),
  check('tenant_lead', sql`${t.minimumLeadMinutes} BETWEEN 0 AND 10080`),
  check('tenant_horizon', sql`${t.horizonDays} BETWEEN 1 AND 365`),
  check('tenant_slot_step', sql`${t.slotStepMinutes} BETWEEN 1 AND 1440`),
  check('tenant_buffer', sql`${t.bufferMinutes} BETWEEN 0 AND 1440`),
  check('tenant_countries', sql`cardinality(${t.allowedContactCountries}) BETWEEN 1 AND 249`),
  check('tenant_voice_pair', sql`(${t.voicePhone} IS NULL) = (${t.voiceProfileRef} IS NULL)`),
  check('tenant_agent_pair', sql`(${t.agentRef} IS NULL) = (${t.agentProfileRef} IS NULL)`),
  check('tenant_calendar_pair', sql`(${t.calendarRef} IS NULL) = (${t.calendarProfileRef} IS NULL)`),
  check('tenant_erasure', sql`(${t.lifecycle} = 'CONFIGURED' AND ${t.offboardedAt} IS NULL AND ${t.eraseAfter} IS NULL)
    OR (${t.lifecycle} = 'OFFBOARDING' AND ${t.offboardedAt} IS NOT NULL AND ${t.eraseAfter} IS NOT NULL
      AND ${t.eraseAfter} = ${t.offboardedAt} + interval '336 hours')`),
  check('tenant_schedule', sql`jsonb_typeof(${t.schedule}) = 'object'
    AND ${t.schedule} ?& ARRAY['schema_version', 'weekly', 'exceptions']
    AND ${t.schedule} - ARRAY['schema_version', 'weekly', 'exceptions'] = '{}'::jsonb
    AND ${t.schedule}->'schema_version' = '1'::jsonb
    AND jsonb_typeof(${t.schedule}->'weekly') = 'object'
    AND jsonb_typeof(${t.schedule}->'exceptions') = 'array'`),
  uniqueIndex('tenant_voice_binding').on(t.voicePhone).where(sql`${t.voicePhone} IS NOT NULL`),
  uniqueIndex('tenant_agent_binding').on(t.agentRef).where(sql`${t.agentRef} IS NOT NULL`),
  uniqueIndex('tenant_calendar_binding').on(t.calendarRef).where(sql`${t.calendarRef} IS NOT NULL`),
  index('tenant_config_erasure').on(t.eraseAfter).where(sql`${t.lifecycle} = 'OFFBOARDING'`),
]);

export const services = pgTable('services', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull().references(() => tenantConfig.tenantId, { onDelete: 'restrict' }),
  name: text('name').notNull(),
  durationMinutes: integer('duration_minutes').notNull(),
  enabled: boolean('enabled').notNull().default(true),
}, (t) => [
  check('service_name', sql`char_length(btrim(${t.name})) BETWEEN 1 AND 160`),
  check('service_duration', sql`${t.durationMinutes} BETWEEN 1 AND 1440`),
  unique('services_tenant_identity').on(t.tenantId, t.id),
]);

export const auditLogs = pgTable('audit_logs', {
  auditId: uuid('audit_id').primaryKey(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'restrict' }),
  hourStart: instant('hour_start').notNull(),
  expiresAt: instant('expires_at').notNull(),
  formatVersion: smallint('format_version').notNull(),
  keyId: text('key_id').notNull(),
  revision: version('revision'),
  nonce: bytes('nonce').notNull(),
  ciphertext: bytes('ciphertext').notNull(),
  authTag: bytes('auth_tag').notNull(),
}, (t) => [
  check('audit_hour_finite', sql`isfinite(${t.hourStart})`),
  check('audit_expiry_finite', sql`isfinite(${t.expiresAt})`),
  check('audit_format', sql`${t.formatVersion} = 1`),
  check('audit_key_id', sql`${t.keyId} ~ '^[a-z][a-z0-9_-]{0,63}$'`),
  check('audit_revision', sql`${t.revision} >= 0`),
  check('audit_nonce', sql`octet_length(${t.nonce}) = 12`),
  check('audit_ciphertext', sql`octet_length(${t.ciphertext}) = 6`),
  check('audit_tag', sql`octet_length(${t.authTag}) = 16`),
  check('audit_hour_bucket', sql`${t.hourStart} = (date_trunc('hour', ${t.hourStart} AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`),
  check('audit_retention', sql`${t.expiresAt} = ${t.hourStart} + interval '720 hours'`),
  unique('audit_tenant_identity').on(t.tenantId, t.auditId),
  unique('audit_key_nonce').on(t.keyId, t.nonce),
  index('audit_logs_tenant_page').on(t.tenantId, t.auditId),
  index('audit_logs_expiry').on(t.expiresAt),
]);

export const auditKeyBudgets = pgTable('audit_key_budgets', {
  keyId: text('key_id').primaryKey(),
  reservedEncryptions: version('reserved_encryptions'),
}, (t) => [
  check('audit_budget_key', sql`${t.keyId} ~ '^[a-z][a-z0-9_-]{0,63}$'`),
  check('audit_budget_cap', sql`${t.reservedEncryptions} BETWEEN 0 AND 16777216`),
]);

export const pilotUsage = pgTable('pilot_usage', {
  tenantId: uuid('tenant_id').primaryKey().references(() => tenants.id, { onDelete: 'restrict' }),
  activatedAt: instant('activated_at'),
  endsAt: instant('ends_at'),
  minutesLimit: integer('minutes_limit').notNull().default(40),
  usedMinutes: version('used_minutes'),
  usageRecoveryRequired: boolean('usage_recovery_required').notNull().default(false),
  expiryAlertRecorded: boolean('expiry_alert_recorded').notNull().default(false),
  minutesAlertRecorded: boolean('minutes_alert_recorded').notNull().default(false),
}, (t) => [
  check('pilot_limit', sql`${t.minutesLimit} > 0`),
  check('pilot_usage_nonnegative', sql`${t.usedMinutes} >= 0`),
  check('pilot_activation_pair', sql`(${t.activatedAt} IS NULL) = (${t.endsAt} IS NULL)`),
  check('pilot_period', sql`${t.endsAt} IS NULL OR ${t.endsAt} > ${t.activatedAt}`),
]);

export const callSessions = pgTable('call_sessions', {
  callId: uuid('call_id').primaryKey(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'restrict' }),
  providerProfileRef: text('provider_profile_ref').notNull(),
  admissionKey: bytes('admission_key').notNull(),
  idempotencyKeyId: text('idempotency_key_id').notNull(),
  providerCallRef: text('provider_call_ref'),
  providerAiRef: text('provider_ai_ref'),
  voiceRuntime: text('voice_runtime'),
  mediaStreamName: text('media_stream_name'),
  mediaStatusUrl: text('media_status_url'),
  aiState: text('ai_state').notNull(),
  aiPresence: text('ai_presence').notNull().default('UNKNOWN'),
  usageState: text('usage_state').notNull(),
  chargedMinutes: integer('charged_minutes'),
  handlingState: text('handling_state').notNull().default('OPEN'),
  primaryOperationId: uuid('primary_operation_id'),
  primaryOperationKind: text('primary_operation_kind'),
  aiStartHour: instant('ai_start_hour'),
  aiEndHour: instant('ai_end_hour'),
  auditId: uuid('audit_id'),
  firstSeenAt: instant('first_seen_at').notNull(),
  expiresAt: instant('expires_at').notNull(),
  aiDeadlineAt: instant('ai_deadline_at'),
  startOwnerToken: uuid('start_owner_token'),
  voiceFinishRequested: boolean('voice_finish_requested').notNull().default(false),
  version: version('version'),
  auditState: text('audit_state').notNull().default('NONE'),
  lifecycleAlertRecorded: boolean('lifecycle_alert_recorded').notNull().default(false),
  usageAlertRecorded: boolean('usage_alert_recorded').notNull().default(false),
}, (t): PgTableExtraConfigValue[] => [
  check('call_admission_key', sql`octet_length(${t.admissionKey}) = 32`),
  check('call_voice_runtime', sql`${t.voiceRuntime} IN ('sip', 'media-streams')`),
  check('call_media_binding', sql`(${t.mediaStreamName} IS NULL AND ${t.mediaStatusUrl} IS NULL
      AND (${t.voiceRuntime} IS DISTINCT FROM 'media-streams' OR ${t.providerAiRef} IS NULL))
    OR (${t.voiceRuntime} IS NOT DISTINCT FROM 'media-streams' AND ${t.providerProfileRef} = 'twilio-ie1'
      AND ${t.providerCallRef} IS NOT NULL AND ${t.providerCallRef} ~* '^CA[0-9a-f]{32}$'
      AND ${t.providerAiRef} IS NOT NULL AND ${t.providerAiRef} ~* '^MZ[0-9a-f]{32}$'
      AND ${t.mediaStreamName} IS NOT NULL AND ${t.mediaStreamName} ~ '^gloso-[a-f0-9]{32}$'
      AND ${t.mediaStatusUrl} IS NOT NULL)`),
  check('call_ai_state', sql`${t.aiState} IN ('ADMITTED', 'ACTIVE', 'END_UNCONFIRMED', 'ENDED', 'REJECTED')`),
  check('call_ai_presence', sql`${t.aiPresence} IN ('UNKNOWN', 'CONNECTED', 'NOT_CONNECTED')`),
  check('call_usage_state', sql`${t.usageState} IN ('PENDING', 'SETTLED', 'NOT_APPLICABLE')`),
  check('call_charged_minutes', sql`${t.chargedMinutes} >= 0`),
  check('call_handling_state', sql`${t.handlingState} IN ('OPEN', 'IN_PROGRESS', 'UNCERTAIN', 'HANDLED')`),
  check('call_primary_kind', sql`${t.primaryOperationKind} IN ('BOOKING', 'RELAY_SMS')`),
  check('call_version', sql`${t.version} >= 0`),
  check('call_retention', sql`${t.expiresAt} > ${t.firstSeenAt} AND ${t.expiresAt} <= ${t.firstSeenAt} + interval '168 hours'`),
  check('call_primary_shape', sql`(${t.handlingState} = 'OPEN' AND ${t.primaryOperationId} IS NULL AND ${t.primaryOperationKind} IS NULL)
    OR (${t.handlingState} <> 'OPEN' AND ${t.primaryOperationId} IS NOT NULL AND ${t.primaryOperationKind} IS NOT NULL)`),
  check('call_settlement_shape', sql`(${t.usageState} = 'SETTLED' AND ${t.chargedMinutes} IS NOT NULL AND ${t.aiState} = 'ENDED'
    AND ${t.aiPresence} IN ('CONNECTED', 'NOT_CONNECTED')) OR (${t.usageState} <> 'SETTLED' AND ${t.chargedMinutes} IS NULL)`),
  check('call_rejection_shape', sql`(${t.aiState} = 'REJECTED') = (${t.usageState} = 'NOT_APPLICABLE')`),
  check('call_no_ai_zero', sql`${t.aiPresence} <> 'NOT_CONNECTED' OR ${t.chargedMinutes} IS NULL OR ${t.chargedMinutes} = 0`),
  check('call_active_connected', sql`${t.aiState} <> 'ACTIVE' OR ${t.aiPresence} = 'CONNECTED'`),
  check('call_connected_start', sql`${t.aiPresence} <> 'CONNECTED' OR ${t.aiStartHour} IS NOT NULL`),
  check('call_end_state', sql`${t.aiEndHour} IS NULL OR ${t.aiState} = 'ENDED'`),
  check('call_start_bucket', sql`${t.aiStartHour} IS NULL OR ${t.aiStartHour} = (date_trunc('hour', ${t.aiStartHour} AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`),
  check('call_end_bucket', sql`${t.aiEndHour} IS NULL OR ${t.aiEndHour} = (date_trunc('hour', ${t.aiEndHour} AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`),
  check('call_hour_order', sql`${t.aiStartHour} IS NULL OR ${t.aiEndHour} IS NULL OR ${t.aiEndHour} >= ${t.aiStartHour}`),
  check('call_audit_state', sql`${t.auditState} IN ('NONE', 'LINKED', 'DETACHED')`),
  check('call_audit_link_shape', sql`(${t.auditState} = 'LINKED' AND ${t.auditId} IS NOT NULL) OR (${t.auditState} IN ('NONE', 'DETACHED') AND ${t.auditId} IS NULL)`),
  check('connected_audit_known', sql`${t.aiPresence} <> 'CONNECTED' OR ${t.auditState} IN ('LINKED', 'DETACHED')`),
  unique('call_tenant_identity').on(t.tenantId, t.callId),
  unique('call_expiry_identity').on(t.tenantId, t.callId, t.expiresAt),
  unique('call_admission_identity').on(t.providerProfileRef, t.admissionKey),
  uniqueIndex('call_twilio_parent').on(t.providerCallRef)
    .where(sql`${t.providerProfileRef} = 'twilio-ie1' AND ${t.providerCallRef} IS NOT NULL`),
  uniqueIndex('call_twilio_child').on(t.providerAiRef)
    .where(sql`${t.providerProfileRef} = 'twilio-ie1' AND ${t.providerAiRef} IS NOT NULL`),
  foreignKey({ name: 'call_audit_fk', columns: [t.tenantId, t.auditId], foreignColumns: [auditLogs.tenantId, auditLogs.auditId] }).onDelete('restrict'),
  foreignKey({ name: 'call_primary_operation_fk', columns: [t.tenantId, t.callId, t.primaryOperationId, t.primaryOperationKind], foreignColumns: [operations.tenantId, operations.callId, operations.operationId, operations.kind] }).onDelete('restrict'),
  uniqueIndex('one_unfinished_ai_per_tenant').on(t.tenantId).where(sql`${t.aiState} IN ('ADMITTED', 'ACTIVE', 'END_UNCONFIRMED')`),
  uniqueIndex('one_session_per_audit').on(t.tenantId, t.auditId).where(sql`${t.auditId} IS NOT NULL`),
  index('unsettled_usage_per_tenant').on(t.tenantId).where(sql`${t.aiState} = 'ENDED' AND ${t.usageState} = 'PENDING'`),
  index('call_sessions_expiry').on(t.expiresAt),
]);

export const callGates = pgTable('call_gates', {
  tenantId: uuid('tenant_id').primaryKey().references(() => tenants.id, { onDelete: 'restrict' }),
  state: text('state').notNull().default('IDLE'),
  callId: uuid('call_id'),
  ownerVersion: version('owner_version'),
  leaseUntil: instant('lease_until'),
}, (t) => [
  check('call_gate_state', sql`${t.state} IN ('IDLE', 'BUSY', 'RECOVERY_REQUIRED')`),
  check('call_gate_version', sql`${t.ownerVersion} >= 0`),
  check('call_gate_shape', sql`(${t.state} = 'BUSY' AND ${t.callId} IS NOT NULL)
    OR (${t.state} IN ('IDLE', 'RECOVERY_REQUIRED') AND ${t.callId} IS NULL AND ${t.leaseUntil} IS NULL)`),
  foreignKey({ name: 'call_gate_session_fk', columns: [t.tenantId, t.callId], foreignColumns: [callSessions.tenantId, callSessions.callId] }).onDelete('restrict'),
]);

export const operations = pgTable('operations', {
  operationId: uuid('operation_id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  callId: uuid('call_id').notNull(),
  kind: text('kind').notNull(),
  operationKey: bytes('operation_key').notNull(),
  status: text('status').notNull(),
  parentOperationId: uuid('parent_operation_id'),
  parentKind: text('parent_kind'),
  providerProfileRef: text('provider_profile_ref').notNull(),
  calendarRef: text('calendar_ref'),
  externalRef: text('external_ref'),
  resultCode: text('result_code'),
  ownerToken: uuid('owner_token'),
  ownerVersion: version('owner_version'),
  dispatchState: text('dispatch_state').notNull().default('PREPARED'),
  dispatchAttempt: integer('dispatch_attempt').notNull().default(0),
  firstSeenAt: instant('first_seen_at').notNull(),
  expiresAt: instant('expires_at').notNull(),
  smsAlertRecorded: boolean('sms_alert_recorded').notNull().default(false),
}, (t): PgTableExtraConfigValue[] => [
  check('operation_kind', sql`${t.kind} IN ('BOOKING', 'RELAY_SMS', 'BOOKING_SMS')`),
  check('operation_key_length', sql`octet_length(${t.operationKey}) = 32`),
  check('operation_status', sql`${t.status} IN ('PENDING', 'COMPLETED', 'FAILED', 'UNCERTAIN')`),
  check('operation_result_code', sql`${t.resultCode} IN ('BOOKED', 'SLOT_CONFLICT', 'STALE_SLOT', 'CALENDAR_UNAVAILABLE_BEFORE_CREATE', 'ACCEPTED_BY_PROVIDER', 'REJECTED_NO_EFFECT', 'NOT_SENT', 'PENDING_VERIFICATION')`),
  check('operation_version', sql`${t.ownerVersion} >= 0`),
  check('operation_dispatch_state', sql`${t.dispatchState} IN ('PREPARED', 'AUTHORIZED')`),
  check('operation_attempt_limit', sql`${t.dispatchAttempt} BETWEEN 0 AND 3`),
  check('operation_retention', sql`${t.firstSeenAt} < ${t.expiresAt} AND ${t.expiresAt} <= ${t.firstSeenAt} + interval '168 hours'`),
  check('operation_parent_shape', sql`(${t.kind} = 'BOOKING_SMS' AND ${t.parentOperationId} IS NOT NULL AND ${t.parentKind} IS NOT NULL AND ${t.parentKind} = 'BOOKING')
    OR (${t.kind} <> 'BOOKING_SMS' AND ${t.parentOperationId} IS NULL AND ${t.parentKind} IS NULL)`),
  check('operation_calendar_required', sql`${t.kind} <> 'BOOKING' OR (${t.calendarRef} IS NOT NULL AND ${t.externalRef} IS NOT NULL)`),
  check('operation_event_id', sql`${t.kind} <> 'BOOKING' OR (char_length(${t.externalRef}) BETWEEN 5 AND 1024 AND ${t.externalRef} ~ '^[0-9a-v]+$')`),
  check('operation_calendar_scope', sql`${t.kind} = 'BOOKING' OR ${t.calendarRef} IS NULL`),
  check('operation_pending_owner', sql`${t.status} <> 'PENDING' OR ${t.ownerToken} IS NOT NULL`),
  check('operation_completed_dispatch', sql`${t.status} <> 'COMPLETED' OR ${t.dispatchState} = 'AUTHORIZED'`),
  check('operation_completed_result', sql`${t.status} <> 'COMPLETED' OR (${t.resultCode} IS NOT NULL
    AND ((${t.kind} = 'BOOKING' AND ${t.resultCode} = 'BOOKED') OR (${t.kind} IN ('RELAY_SMS', 'BOOKING_SMS') AND ${t.resultCode} = 'ACCEPTED_BY_PROVIDER')))`),
  check('operation_result_matrix', sql`(${t.status} IN ('PENDING', 'UNCERTAIN') AND (${t.resultCode} IS NULL OR ${t.resultCode} = 'PENDING_VERIFICATION'))
    OR ${t.status} = 'COMPLETED'
    OR (${t.status} = 'FAILED' AND (${t.resultCode} IS NULL
      OR (${t.kind} = 'BOOKING' AND ${t.resultCode} IN ('SLOT_CONFLICT', 'STALE_SLOT', 'CALENDAR_UNAVAILABLE_BEFORE_CREATE', 'REJECTED_NO_EFFECT'))
      OR (${t.kind} IN ('RELAY_SMS', 'BOOKING_SMS') AND ${t.resultCode} IN ('REJECTED_NO_EFFECT', 'NOT_SENT'))))`),
  check('operation_dispatch_shape', sql`(${t.dispatchState} = 'PREPARED' AND ${t.dispatchAttempt} = 0)
    OR (${t.dispatchState} = 'AUTHORIZED' AND ${t.dispatchAttempt} >= 1)`),
  check('operation_single_insert', sql`${t.kind} <> 'BOOKING' OR ${t.dispatchAttempt} <= 1`),
  unique('operation_key_identity').on(t.tenantId, t.operationKey),
  unique('operation_call_identity').on(t.tenantId, t.callId, t.operationId, t.kind),
  unique('operation_recovery_identity').on(t.tenantId, t.callId, t.operationId, t.kind, t.expiresAt),
  foreignKey({ name: 'operation_session_fk', columns: [t.tenantId, t.callId, t.expiresAt], foreignColumns: [callSessions.tenantId, callSessions.callId, callSessions.expiresAt] }).onDelete('restrict'),
  foreignKey({ name: 'operation_parent_fk', columns: [t.tenantId, t.callId, t.parentOperationId, t.parentKind], foreignColumns: [t.tenantId, t.callId, t.operationId, t.kind] }).onDelete('restrict'),
  uniqueIndex('one_primary_claim_per_call').on(t.tenantId, t.callId).where(sql`${t.kind} IN ('BOOKING', 'RELAY_SMS') AND ${t.status} IN ('PENDING', 'UNCERTAIN', 'COMPLETED')`),
  uniqueIndex('one_notification_per_booking').on(t.parentOperationId).where(sql`${t.kind} = 'BOOKING_SMS'`),
  index('operations_expiry').on(t.expiresAt),
]);

export const bookingGates = pgTable('booking_gates', {
  tenantId: uuid('tenant_id').primaryKey().references(() => tenants.id, { onDelete: 'restrict' }),
  state: text('state').notNull().default('IDLE'),
  ownerVersion: version('owner_version'),
  callId: uuid('call_id'),
  operationId: uuid('operation_id'),
  operationKind: text('operation_kind'),
  operationExpiresAt: instant('operation_expires_at'),
  ownerToken: uuid('owner_token'),
  leaseUntil: instant('lease_until'),
  recoveryAlertRecorded: boolean('recovery_alert_recorded').notNull().default(false),
}, (t) => [
  check('booking_gate_state', sql`${t.state} IN ('IDLE', 'BUSY', 'RECOVERY_REQUIRED')`),
  check('booking_gate_version', sql`${t.ownerVersion} >= 0`),
  check('booking_gate_shape', sql`(${t.state} = 'IDLE' AND ${t.callId} IS NULL AND ${t.operationId} IS NULL AND ${t.operationKind} IS NULL AND ${t.operationExpiresAt} IS NULL AND ${t.ownerToken} IS NULL AND ${t.leaseUntil} IS NULL)
    OR (${t.state} IN ('BUSY', 'RECOVERY_REQUIRED') AND ${t.callId} IS NOT NULL AND ${t.operationId} IS NOT NULL
      AND ${t.operationKind} IS NOT NULL AND ${t.operationKind} = 'BOOKING' AND ${t.operationExpiresAt} IS NOT NULL
      AND ((${t.state} = 'BUSY' AND ${t.ownerToken} IS NOT NULL AND ${t.leaseUntil} IS NOT NULL AND ${t.leaseUntil} <= ${t.operationExpiresAt})
        OR (${t.state} = 'RECOVERY_REQUIRED' AND ${t.ownerToken} IS NULL AND ${t.leaseUntil} IS NULL)))
    OR (${t.state} = 'RECOVERY_REQUIRED' AND ${t.callId} IS NULL AND ${t.operationId} IS NULL AND ${t.operationKind} IS NULL AND ${t.operationExpiresAt} IS NULL AND ${t.ownerToken} IS NULL AND ${t.leaseUntil} IS NULL)`),
  check('idle_recovery_alert_clear', sql`${t.state} <> 'IDLE' OR NOT ${t.recoveryAlertRecorded}`),
  foreignKey({ name: 'booking_gate_operation_fk', columns: [t.tenantId, t.callId, t.operationId, t.operationKind, t.operationExpiresAt], foreignColumns: [operations.tenantId, operations.callId, operations.operationId, operations.kind, operations.expiresAt] }).onDelete('restrict'),
]);

export const bookingRecoveryChecks = pgTable('booking_recovery_checks', {
  tenantId: uuid('tenant_id').primaryKey().references(() => tenants.id, { onDelete: 'restrict' }),
  checkId: uuid('check_id').notNull().unique('booking_check_identity'),
  gateVersion: bigint('gate_version', { mode: 'bigint' }).notNull(),
  operationOwnerVersion: bigint('operation_owner_version', { mode: 'bigint' }).notNull(),
  callId: uuid('call_id').notNull(),
  operationId: uuid('operation_id').notNull(),
  operationKind: text('operation_kind').notNull().default('BOOKING'),
  operationExpiresAt: instant('operation_expires_at').notNull(),
  observation: text('observation').notNull(),
  evidenceSource: text('evidence_source').notNull(),
  checkedAt: instant('checked_at').notNull(),
  validUntil: instant('valid_until').notNull(),
}, (t) => [
  check('booking_check_gate_version', sql`${t.gateVersion} >= 0`),
  check('booking_check_owner_version', sql`${t.operationOwnerVersion} >= 0`),
  check('booking_check_kind', sql`${t.operationKind} = 'BOOKING'`),
  check('booking_check_observation', sql`${t.observation} IN ('MATCHED', 'NEVER_AUTHORIZED', 'TERMINAL_NO_CREATE', 'NOT_FOUND', 'MISMATCH', 'UNAVAILABLE')`),
  check('booking_check_source', sql`${t.evidenceSource} IN ('EVENT_READ', 'DISPATCH_REVOKED', 'DISPATCH_RESPONSE', 'MOCK_TERMINAL')`),
  check('booking_check_ttl', sql`${t.checkedAt} < ${t.validUntil} AND ${t.validUntil} <= ${t.checkedAt} + interval '5 minutes' AND ${t.validUntil} <= ${t.operationExpiresAt}`),
  check('booking_check_evidence', sql`(${t.observation} = 'MATCHED' AND ${t.evidenceSource} IN ('EVENT_READ', 'DISPATCH_RESPONSE'))
    OR (${t.observation} IN ('NOT_FOUND', 'MISMATCH', 'UNAVAILABLE') AND ${t.evidenceSource} = 'EVENT_READ')
    OR (${t.observation} = 'NEVER_AUTHORIZED' AND ${t.evidenceSource} = 'DISPATCH_REVOKED')
    OR (${t.observation} = 'TERMINAL_NO_CREATE' AND ${t.evidenceSource} IN ('DISPATCH_RESPONSE', 'MOCK_TERMINAL'))`),
  foreignKey({ name: 'booking_check_operation_fk', columns: [t.tenantId, t.callId, t.operationId, t.operationKind, t.operationExpiresAt], foreignColumns: [operations.tenantId, operations.callId, operations.operationId, operations.kind, operations.expiresAt] }).onDelete('restrict'),
  index('booking_recovery_checks_expiry').on(t.validUntil),
]);

export const adminActions = pgTable('admin_actions', {
  actionId: uuid('action_id').primaryKey(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'restrict' }),
  actor: text('actor').notNull(),
  action: text('action').notNull(),
  occurredAt: instant('occurred_at').notNull(),
  expiresAt: instant('expires_at').notNull(),
}, (t) => [
  check('admin_actor', sql`${t.actor} IN ('ADMIN', 'OPERATOR')`),
  check('admin_action', sql`${t.action} IN ('TENANT_CREATED', 'CONFIG_CHANGED', 'SERVICES_REPLACED', 'SCHEDULE_REPLACED', 'PILOT_ACTIVATED', 'ADMISSION_PAUSED', 'ADMISSION_RESUMED', 'OFFBOARDING_STARTED', 'RECOVERY_RESOLVED')`),
  check('admin_time', sql`isfinite(${t.occurredAt})`),
  check('admin_retention', sql`${t.expiresAt} = ${t.occurredAt} + interval '168 hours'`),
  index('admin_actions_expiry').on(t.expiresAt),
]);

export const tenantCreateKeys = pgTable('tenant_create_keys', {
  keyDigest: bytes('key_digest').primaryKey(),
  tenantId: uuid('tenant_id').unique('create_key_tenant_identity').references(() => tenants.id, { onDelete: 'restrict' }),
  state: text('state').notNull(),
  firstSeenAt: instant('first_seen_at').notNull(),
  expiresAt: instant('expires_at').notNull(),
}, (t) => [
  check('create_key_digest', sql`octet_length(${t.keyDigest}) = 32`),
  check('create_key_state', sql`${t.state} IN ('CREATED', 'RETIRED')`),
  check('create_key_time', sql`isfinite(${t.firstSeenAt})`),
  check('create_key_retention', sql`${t.expiresAt} = ${t.firstSeenAt} + interval '168 hours'`),
  check('create_key_shape', sql`(${t.state} = 'CREATED' AND ${t.tenantId} IS NOT NULL) OR (${t.state} = 'RETIRED' AND ${t.tenantId} IS NULL)`),
  index('tenant_create_keys_expiry').on(t.expiresAt),
]);

export const technicalAlerts = pgTable('technical_alerts', {
  alertId: uuid('alert_id').primaryKey(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'restrict' }),
  category: text('category').notNull(),
  code: text('code').notNull(),
  requiresReview: boolean('requires_review').notNull(),
  state: text('state').notNull().default('READY'),
  ownerToken: uuid('owner_token'),
  firstSeenAt: instant('first_seen_at').notNull(),
  expiresAt: instant('expires_at').notNull(),
}, (t) => [
  check('alert_state', sql`${t.state} IN ('READY', 'AUTHORIZED', 'ACCEPTED', 'REJECTED', 'UNKNOWN')`),
  check('alert_time', sql`isfinite(${t.firstSeenAt})`),
  check('alert_retention', sql`${t.firstSeenAt} < ${t.expiresAt} AND ${t.expiresAt} <= ${t.firstSeenAt} + interval '168 hours'`),
  check('alert_owner_shape', sql`(${t.state} = 'READY' AND ${t.ownerToken} IS NULL) OR (${t.state} <> 'READY' AND ${t.ownerToken} IS NOT NULL)`),
  check('alert_allowlist', sql`(${t.category} = 'PILOT_EXPIRED' AND ${t.code} = 'PILOT_ENDED' AND NOT ${t.requiresReview})
    OR (${t.category} = 'PILOT_MINUTES_EXHAUSTED' AND ${t.code} = 'MINUTES_EXHAUSTED' AND NOT ${t.requiresReview})
    OR (${t.category} = 'SMS_FAILURE' AND ${t.code} IN ('SMS_REJECTED', 'SMS_OUTCOME_UNKNOWN', 'SMS_NOT_SENT') AND ${t.requiresReview})
    OR (${t.category} = 'CALENDAR_RECOVERY_REQUIRED' AND ${t.code} = 'CALENDAR_OUTCOME_UNKNOWN' AND ${t.requiresReview})
    OR (${t.category} = 'AI_RECOVERY_REQUIRED' AND ${t.code} = 'AI_END_UNCONFIRMED' AND ${t.requiresReview})
    OR (${t.category} = 'USAGE_UNRESOLVED' AND ${t.code} IN ('AI_DURATION_UNKNOWN', 'AI_FINAL_CONFLICT') AND ${t.requiresReview})`),
  index('technical_alerts_ready').on(t.tenantId, t.alertId).where(sql`${t.state} = 'READY'`),
  index('technical_alerts_expiry').on(t.expiresAt),
]);
