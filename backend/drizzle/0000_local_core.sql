CREATE TABLE "admin_actions" (
	"action_id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "admin_actor" CHECK ("admin_actions"."actor" IN ('ADMIN', 'OPERATOR')),
	CONSTRAINT "admin_action" CHECK ("admin_actions"."action" IN ('TENANT_CREATED', 'CONFIG_CHANGED', 'SERVICES_REPLACED', 'SCHEDULE_REPLACED', 'PILOT_ACTIVATED', 'ADMISSION_PAUSED', 'ADMISSION_RESUMED', 'OFFBOARDING_STARTED', 'RECOVERY_RESOLVED')),
	CONSTRAINT "admin_time" CHECK (isfinite("admin_actions"."occurred_at")),
	CONSTRAINT "admin_retention" CHECK ("admin_actions"."expires_at" = "admin_actions"."occurred_at" + interval '168 hours')
);
--> statement-breakpoint
CREATE TABLE "audit_key_budgets" (
	"key_id" text PRIMARY KEY NOT NULL,
	"reserved_encryptions" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "audit_budget_key" CHECK ("audit_key_budgets"."key_id" ~ '^[a-z][a-z0-9_-]{0,63}$'),
	CONSTRAINT "audit_budget_cap" CHECK ("audit_key_budgets"."reserved_encryptions" BETWEEN 0 AND 16777216)
);
--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"audit_id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"hour_start" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"format_version" smallint NOT NULL,
	"key_id" text NOT NULL,
	"revision" bigint DEFAULT 0 NOT NULL,
	"nonce" "bytea" NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"auth_tag" "bytea" NOT NULL,
	CONSTRAINT "audit_tenant_identity" UNIQUE("tenant_id","audit_id"),
	CONSTRAINT "audit_key_nonce" UNIQUE("key_id","nonce"),
	CONSTRAINT "audit_hour_finite" CHECK (isfinite("audit_logs"."hour_start")),
	CONSTRAINT "audit_expiry_finite" CHECK (isfinite("audit_logs"."expires_at")),
	CONSTRAINT "audit_format" CHECK ("audit_logs"."format_version" = 1),
	CONSTRAINT "audit_key_id" CHECK ("audit_logs"."key_id" ~ '^[a-z][a-z0-9_-]{0,63}$'),
	CONSTRAINT "audit_revision" CHECK ("audit_logs"."revision" >= 0),
	CONSTRAINT "audit_nonce" CHECK (octet_length("audit_logs"."nonce") = 12),
	CONSTRAINT "audit_ciphertext" CHECK (octet_length("audit_logs"."ciphertext") = 6),
	CONSTRAINT "audit_tag" CHECK (octet_length("audit_logs"."auth_tag") = 16),
	CONSTRAINT "audit_hour_bucket" CHECK ("audit_logs"."hour_start" = (date_trunc('hour', "audit_logs"."hour_start" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')),
	CONSTRAINT "audit_retention" CHECK ("audit_logs"."expires_at" = "audit_logs"."hour_start" + interval '720 hours')
);
--> statement-breakpoint
CREATE TABLE "booking_gates" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"state" text DEFAULT 'IDLE' NOT NULL,
	"owner_version" bigint DEFAULT 0 NOT NULL,
	"call_id" uuid,
	"operation_id" uuid,
	"operation_kind" text,
	"operation_expires_at" timestamp with time zone,
	"owner_token" uuid,
	"lease_until" timestamp with time zone,
	"recovery_alert_recorded" boolean DEFAULT false NOT NULL,
	CONSTRAINT "booking_gate_state" CHECK ("booking_gates"."state" IN ('IDLE', 'BUSY', 'RECOVERY_REQUIRED')),
	CONSTRAINT "booking_gate_version" CHECK ("booking_gates"."owner_version" >= 0),
	CONSTRAINT "booking_gate_shape" CHECK (("booking_gates"."state" = 'IDLE' AND "booking_gates"."call_id" IS NULL AND "booking_gates"."operation_id" IS NULL AND "booking_gates"."operation_kind" IS NULL AND "booking_gates"."operation_expires_at" IS NULL AND "booking_gates"."owner_token" IS NULL AND "booking_gates"."lease_until" IS NULL)
    OR ("booking_gates"."state" IN ('BUSY', 'RECOVERY_REQUIRED') AND "booking_gates"."call_id" IS NOT NULL AND "booking_gates"."operation_id" IS NOT NULL
      AND "booking_gates"."operation_kind" IS NOT NULL AND "booking_gates"."operation_kind" = 'BOOKING' AND "booking_gates"."operation_expires_at" IS NOT NULL
      AND (("booking_gates"."state" = 'BUSY' AND "booking_gates"."owner_token" IS NOT NULL AND "booking_gates"."lease_until" IS NOT NULL AND "booking_gates"."lease_until" <= "booking_gates"."operation_expires_at")
        OR ("booking_gates"."state" = 'RECOVERY_REQUIRED' AND "booking_gates"."owner_token" IS NULL AND "booking_gates"."lease_until" IS NULL)))
    OR ("booking_gates"."state" = 'RECOVERY_REQUIRED' AND "booking_gates"."call_id" IS NULL AND "booking_gates"."operation_id" IS NULL AND "booking_gates"."operation_kind" IS NULL AND "booking_gates"."operation_expires_at" IS NULL AND "booking_gates"."owner_token" IS NULL AND "booking_gates"."lease_until" IS NULL)),
	CONSTRAINT "idle_recovery_alert_clear" CHECK ("booking_gates"."state" <> 'IDLE' OR NOT "booking_gates"."recovery_alert_recorded")
);
--> statement-breakpoint
CREATE TABLE "booking_recovery_checks" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"check_id" uuid NOT NULL,
	"gate_version" bigint NOT NULL,
	"operation_owner_version" bigint NOT NULL,
	"call_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"operation_kind" text DEFAULT 'BOOKING' NOT NULL,
	"operation_expires_at" timestamp with time zone NOT NULL,
	"observation" text NOT NULL,
	"evidence_source" text NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	CONSTRAINT "booking_check_identity" UNIQUE("check_id"),
	CONSTRAINT "booking_check_gate_version" CHECK ("booking_recovery_checks"."gate_version" >= 0),
	CONSTRAINT "booking_check_owner_version" CHECK ("booking_recovery_checks"."operation_owner_version" >= 0),
	CONSTRAINT "booking_check_kind" CHECK ("booking_recovery_checks"."operation_kind" = 'BOOKING'),
	CONSTRAINT "booking_check_observation" CHECK ("booking_recovery_checks"."observation" IN ('MATCHED', 'NEVER_AUTHORIZED', 'TERMINAL_NO_CREATE', 'NOT_FOUND', 'MISMATCH', 'UNAVAILABLE')),
	CONSTRAINT "booking_check_source" CHECK ("booking_recovery_checks"."evidence_source" IN ('EVENT_READ', 'DISPATCH_REVOKED', 'DISPATCH_RESPONSE', 'MOCK_TERMINAL')),
	CONSTRAINT "booking_check_ttl" CHECK ("booking_recovery_checks"."checked_at" < "booking_recovery_checks"."valid_until" AND "booking_recovery_checks"."valid_until" <= "booking_recovery_checks"."checked_at" + interval '5 minutes' AND "booking_recovery_checks"."valid_until" <= "booking_recovery_checks"."operation_expires_at"),
	CONSTRAINT "booking_check_evidence" CHECK (("booking_recovery_checks"."observation" = 'MATCHED' AND "booking_recovery_checks"."evidence_source" IN ('EVENT_READ', 'DISPATCH_RESPONSE'))
    OR ("booking_recovery_checks"."observation" IN ('NOT_FOUND', 'MISMATCH', 'UNAVAILABLE') AND "booking_recovery_checks"."evidence_source" = 'EVENT_READ')
    OR ("booking_recovery_checks"."observation" = 'NEVER_AUTHORIZED' AND "booking_recovery_checks"."evidence_source" = 'DISPATCH_REVOKED')
    OR ("booking_recovery_checks"."observation" = 'TERMINAL_NO_CREATE' AND "booking_recovery_checks"."evidence_source" IN ('DISPATCH_RESPONSE', 'MOCK_TERMINAL')))
);
--> statement-breakpoint
CREATE TABLE "call_gates" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"state" text DEFAULT 'IDLE' NOT NULL,
	"call_id" uuid,
	"owner_version" bigint DEFAULT 0 NOT NULL,
	"lease_until" timestamp with time zone,
	CONSTRAINT "call_gate_state" CHECK ("call_gates"."state" IN ('IDLE', 'BUSY', 'RECOVERY_REQUIRED')),
	CONSTRAINT "call_gate_version" CHECK ("call_gates"."owner_version" >= 0),
	CONSTRAINT "call_gate_shape" CHECK (("call_gates"."state" = 'BUSY' AND "call_gates"."call_id" IS NOT NULL)
    OR ("call_gates"."state" IN ('IDLE', 'RECOVERY_REQUIRED') AND "call_gates"."call_id" IS NULL AND "call_gates"."lease_until" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "call_sessions" (
	"call_id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"provider_profile_ref" text NOT NULL,
	"admission_key" "bytea" NOT NULL,
	"idempotency_key_id" text NOT NULL,
	"provider_call_ref" text,
	"provider_ai_ref" text,
	"ai_state" text NOT NULL,
	"ai_presence" text DEFAULT 'UNKNOWN' NOT NULL,
	"usage_state" text NOT NULL,
	"charged_minutes" integer,
	"handling_state" text DEFAULT 'OPEN' NOT NULL,
	"primary_operation_id" uuid,
	"primary_operation_kind" text,
	"ai_start_hour" timestamp with time zone,
	"ai_end_hour" timestamp with time zone,
	"audit_id" uuid,
	"first_seen_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ai_deadline_at" timestamp with time zone,
	"start_owner_token" uuid,
	"version" bigint DEFAULT 0 NOT NULL,
	"audit_state" text DEFAULT 'NONE' NOT NULL,
	"lifecycle_alert_recorded" boolean DEFAULT false NOT NULL,
	"usage_alert_recorded" boolean DEFAULT false NOT NULL,
	CONSTRAINT "call_tenant_identity" UNIQUE("tenant_id","call_id"),
	CONSTRAINT "call_expiry_identity" UNIQUE("tenant_id","call_id","expires_at"),
	CONSTRAINT "call_admission_identity" UNIQUE("provider_profile_ref","admission_key"),
	CONSTRAINT "call_admission_key" CHECK (octet_length("call_sessions"."admission_key") = 32),
	CONSTRAINT "call_ai_state" CHECK ("call_sessions"."ai_state" IN ('ADMITTED', 'ACTIVE', 'END_UNCONFIRMED', 'ENDED', 'REJECTED')),
	CONSTRAINT "call_ai_presence" CHECK ("call_sessions"."ai_presence" IN ('UNKNOWN', 'CONNECTED', 'NOT_CONNECTED')),
	CONSTRAINT "call_usage_state" CHECK ("call_sessions"."usage_state" IN ('PENDING', 'SETTLED', 'NOT_APPLICABLE')),
	CONSTRAINT "call_charged_minutes" CHECK ("call_sessions"."charged_minutes" >= 0),
	CONSTRAINT "call_handling_state" CHECK ("call_sessions"."handling_state" IN ('OPEN', 'IN_PROGRESS', 'UNCERTAIN', 'HANDLED')),
	CONSTRAINT "call_primary_kind" CHECK ("call_sessions"."primary_operation_kind" IN ('BOOKING', 'RELAY_SMS')),
	CONSTRAINT "call_version" CHECK ("call_sessions"."version" >= 0),
	CONSTRAINT "call_retention" CHECK ("call_sessions"."expires_at" > "call_sessions"."first_seen_at" AND "call_sessions"."expires_at" <= "call_sessions"."first_seen_at" + interval '168 hours'),
	CONSTRAINT "call_primary_shape" CHECK (("call_sessions"."handling_state" = 'OPEN' AND "call_sessions"."primary_operation_id" IS NULL AND "call_sessions"."primary_operation_kind" IS NULL)
    OR ("call_sessions"."handling_state" <> 'OPEN' AND "call_sessions"."primary_operation_id" IS NOT NULL AND "call_sessions"."primary_operation_kind" IS NOT NULL)),
	CONSTRAINT "call_settlement_shape" CHECK (("call_sessions"."usage_state" = 'SETTLED' AND "call_sessions"."charged_minutes" IS NOT NULL AND "call_sessions"."ai_state" = 'ENDED'
    AND "call_sessions"."ai_presence" IN ('CONNECTED', 'NOT_CONNECTED')) OR ("call_sessions"."usage_state" <> 'SETTLED' AND "call_sessions"."charged_minutes" IS NULL)),
	CONSTRAINT "call_rejection_shape" CHECK (("call_sessions"."ai_state" = 'REJECTED') = ("call_sessions"."usage_state" = 'NOT_APPLICABLE')),
	CONSTRAINT "call_no_ai_zero" CHECK ("call_sessions"."ai_presence" <> 'NOT_CONNECTED' OR "call_sessions"."charged_minutes" IS NULL OR "call_sessions"."charged_minutes" = 0),
	CONSTRAINT "call_active_connected" CHECK ("call_sessions"."ai_state" <> 'ACTIVE' OR "call_sessions"."ai_presence" = 'CONNECTED'),
	CONSTRAINT "call_connected_start" CHECK ("call_sessions"."ai_presence" <> 'CONNECTED' OR "call_sessions"."ai_start_hour" IS NOT NULL),
	CONSTRAINT "call_end_state" CHECK ("call_sessions"."ai_end_hour" IS NULL OR "call_sessions"."ai_state" = 'ENDED'),
	CONSTRAINT "call_start_bucket" CHECK ("call_sessions"."ai_start_hour" IS NULL OR "call_sessions"."ai_start_hour" = (date_trunc('hour', "call_sessions"."ai_start_hour" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')),
	CONSTRAINT "call_end_bucket" CHECK ("call_sessions"."ai_end_hour" IS NULL OR "call_sessions"."ai_end_hour" = (date_trunc('hour', "call_sessions"."ai_end_hour" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')),
	CONSTRAINT "call_hour_order" CHECK ("call_sessions"."ai_start_hour" IS NULL OR "call_sessions"."ai_end_hour" IS NULL OR "call_sessions"."ai_end_hour" >= "call_sessions"."ai_start_hour"),
	CONSTRAINT "call_audit_state" CHECK ("call_sessions"."audit_state" IN ('NONE', 'LINKED', 'DETACHED')),
	CONSTRAINT "call_audit_link_shape" CHECK (("call_sessions"."audit_state" = 'LINKED' AND "call_sessions"."audit_id" IS NOT NULL) OR ("call_sessions"."audit_state" IN ('NONE', 'DETACHED') AND "call_sessions"."audit_id" IS NULL)),
	CONSTRAINT "connected_audit_known" CHECK ("call_sessions"."ai_presence" <> 'CONNECTED' OR "call_sessions"."audit_state" IN ('LINKED', 'DETACHED'))
);
--> statement-breakpoint
CREATE TABLE "operations" (
	"operation_id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"call_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"operation_key" "bytea" NOT NULL,
	"status" text NOT NULL,
	"parent_operation_id" uuid,
	"parent_kind" text,
	"provider_profile_ref" text NOT NULL,
	"calendar_ref" text,
	"external_ref" text,
	"result_code" text,
	"owner_token" uuid,
	"owner_version" bigint DEFAULT 0 NOT NULL,
	"dispatch_state" text DEFAULT 'PREPARED' NOT NULL,
	"dispatch_attempt" integer DEFAULT 0 NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"sms_alert_recorded" boolean DEFAULT false NOT NULL,
	CONSTRAINT "operation_key_identity" UNIQUE("tenant_id","operation_key"),
	CONSTRAINT "operation_call_identity" UNIQUE("tenant_id","call_id","operation_id","kind"),
	CONSTRAINT "operation_recovery_identity" UNIQUE("tenant_id","call_id","operation_id","kind","expires_at"),
	CONSTRAINT "operation_kind" CHECK ("operations"."kind" IN ('BOOKING', 'RELAY_SMS', 'BOOKING_SMS')),
	CONSTRAINT "operation_key_length" CHECK (octet_length("operations"."operation_key") = 32),
	CONSTRAINT "operation_status" CHECK ("operations"."status" IN ('PENDING', 'COMPLETED', 'FAILED', 'UNCERTAIN')),
	CONSTRAINT "operation_result_code" CHECK ("operations"."result_code" IN ('BOOKED', 'SLOT_CONFLICT', 'STALE_SLOT', 'CALENDAR_UNAVAILABLE_BEFORE_CREATE', 'ACCEPTED_BY_PROVIDER', 'REJECTED_NO_EFFECT', 'NOT_SENT', 'PENDING_VERIFICATION')),
	CONSTRAINT "operation_version" CHECK ("operations"."owner_version" >= 0),
	CONSTRAINT "operation_dispatch_state" CHECK ("operations"."dispatch_state" IN ('PREPARED', 'AUTHORIZED')),
	CONSTRAINT "operation_attempt_limit" CHECK ("operations"."dispatch_attempt" BETWEEN 0 AND 3),
	CONSTRAINT "operation_retention" CHECK ("operations"."first_seen_at" < "operations"."expires_at" AND "operations"."expires_at" <= "operations"."first_seen_at" + interval '168 hours'),
	CONSTRAINT "operation_parent_shape" CHECK (("operations"."kind" = 'BOOKING_SMS' AND "operations"."parent_operation_id" IS NOT NULL AND "operations"."parent_kind" IS NOT NULL AND "operations"."parent_kind" = 'BOOKING')
    OR ("operations"."kind" <> 'BOOKING_SMS' AND "operations"."parent_operation_id" IS NULL AND "operations"."parent_kind" IS NULL)),
	CONSTRAINT "operation_calendar_required" CHECK ("operations"."kind" <> 'BOOKING' OR ("operations"."calendar_ref" IS NOT NULL AND "operations"."external_ref" IS NOT NULL)),
	CONSTRAINT "operation_event_id" CHECK ("operations"."kind" <> 'BOOKING' OR (char_length("operations"."external_ref") BETWEEN 5 AND 1024 AND "operations"."external_ref" ~ '^[0-9a-v]+$')),
	CONSTRAINT "operation_calendar_scope" CHECK ("operations"."kind" = 'BOOKING' OR "operations"."calendar_ref" IS NULL),
	CONSTRAINT "operation_pending_owner" CHECK ("operations"."status" <> 'PENDING' OR "operations"."owner_token" IS NOT NULL),
	CONSTRAINT "operation_completed_dispatch" CHECK ("operations"."status" <> 'COMPLETED' OR "operations"."dispatch_state" = 'AUTHORIZED'),
	CONSTRAINT "operation_completed_result" CHECK ("operations"."status" <> 'COMPLETED' OR ("operations"."result_code" IS NOT NULL
    AND (("operations"."kind" = 'BOOKING' AND "operations"."result_code" = 'BOOKED') OR ("operations"."kind" IN ('RELAY_SMS', 'BOOKING_SMS') AND "operations"."result_code" = 'ACCEPTED_BY_PROVIDER')))),
	CONSTRAINT "operation_result_matrix" CHECK (("operations"."status" IN ('PENDING', 'UNCERTAIN') AND ("operations"."result_code" IS NULL OR "operations"."result_code" = 'PENDING_VERIFICATION'))
    OR "operations"."status" = 'COMPLETED'
    OR ("operations"."status" = 'FAILED' AND ("operations"."result_code" IS NULL
      OR ("operations"."kind" = 'BOOKING' AND "operations"."result_code" IN ('SLOT_CONFLICT', 'STALE_SLOT', 'CALENDAR_UNAVAILABLE_BEFORE_CREATE', 'REJECTED_NO_EFFECT'))
      OR ("operations"."kind" IN ('RELAY_SMS', 'BOOKING_SMS') AND "operations"."result_code" IN ('REJECTED_NO_EFFECT', 'NOT_SENT'))))),
	CONSTRAINT "operation_dispatch_shape" CHECK (("operations"."dispatch_state" = 'PREPARED' AND "operations"."dispatch_attempt" = 0)
    OR ("operations"."dispatch_state" = 'AUTHORIZED' AND "operations"."dispatch_attempt" >= 1)),
	CONSTRAINT "operation_single_insert" CHECK ("operations"."kind" <> 'BOOKING' OR "operations"."dispatch_attempt" <= 1)
);
--> statement-breakpoint
CREATE TABLE "pilot_usage" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"activated_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"minutes_limit" integer DEFAULT 40 NOT NULL,
	"used_minutes" bigint DEFAULT 0 NOT NULL,
	"usage_recovery_required" boolean DEFAULT false NOT NULL,
	"expiry_alert_recorded" boolean DEFAULT false NOT NULL,
	"minutes_alert_recorded" boolean DEFAULT false NOT NULL,
	CONSTRAINT "pilot_limit" CHECK ("pilot_usage"."minutes_limit" > 0),
	CONSTRAINT "pilot_usage_nonnegative" CHECK ("pilot_usage"."used_minutes" >= 0),
	CONSTRAINT "pilot_activation_pair" CHECK (("pilot_usage"."activated_at" IS NULL) = ("pilot_usage"."ends_at" IS NULL)),
	CONSTRAINT "pilot_period" CHECK ("pilot_usage"."ends_at" IS NULL OR "pilot_usage"."ends_at" > "pilot_usage"."activated_at")
);
--> statement-breakpoint
CREATE TABLE "services" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"duration_minutes" integer NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	CONSTRAINT "services_tenant_identity" UNIQUE("tenant_id","id"),
	CONSTRAINT "service_name" CHECK (char_length(btrim("services"."name")) BETWEEN 1 AND 160),
	CONSTRAINT "service_duration" CHECK ("services"."duration_minutes" BETWEEN 1 AND 1440)
);
--> statement-breakpoint
CREATE TABLE "technical_alerts" (
	"alert_id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"category" text NOT NULL,
	"code" text NOT NULL,
	"requires_review" boolean NOT NULL,
	"state" text DEFAULT 'READY' NOT NULL,
	"owner_token" uuid,
	"first_seen_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "alert_state" CHECK ("technical_alerts"."state" IN ('READY', 'AUTHORIZED', 'ACCEPTED', 'REJECTED', 'UNKNOWN')),
	CONSTRAINT "alert_time" CHECK (isfinite("technical_alerts"."first_seen_at")),
	CONSTRAINT "alert_retention" CHECK ("technical_alerts"."first_seen_at" < "technical_alerts"."expires_at" AND "technical_alerts"."expires_at" <= "technical_alerts"."first_seen_at" + interval '168 hours'),
	CONSTRAINT "alert_owner_shape" CHECK (("technical_alerts"."state" = 'READY' AND "technical_alerts"."owner_token" IS NULL) OR ("technical_alerts"."state" <> 'READY' AND "technical_alerts"."owner_token" IS NOT NULL)),
	CONSTRAINT "alert_allowlist" CHECK (("technical_alerts"."category" = 'PILOT_EXPIRED' AND "technical_alerts"."code" = 'PILOT_ENDED' AND NOT "technical_alerts"."requires_review")
    OR ("technical_alerts"."category" = 'PILOT_MINUTES_EXHAUSTED' AND "technical_alerts"."code" = 'MINUTES_EXHAUSTED' AND NOT "technical_alerts"."requires_review")
    OR ("technical_alerts"."category" = 'SMS_FAILURE' AND "technical_alerts"."code" IN ('SMS_REJECTED', 'SMS_OUTCOME_UNKNOWN', 'SMS_NOT_SENT') AND "technical_alerts"."requires_review")
    OR ("technical_alerts"."category" = 'CALENDAR_RECOVERY_REQUIRED' AND "technical_alerts"."code" = 'CALENDAR_OUTCOME_UNKNOWN' AND "technical_alerts"."requires_review")
    OR ("technical_alerts"."category" = 'AI_RECOVERY_REQUIRED' AND "technical_alerts"."code" = 'AI_END_UNCONFIRMED' AND "technical_alerts"."requires_review")
    OR ("technical_alerts"."category" = 'USAGE_UNRESOLVED' AND "technical_alerts"."code" IN ('AI_DURATION_UNKNOWN', 'AI_FINAL_CONFLICT') AND "technical_alerts"."requires_review"))
);
--> statement-breakpoint
CREATE TABLE "tenant_config" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"lifecycle" text DEFAULT 'CONFIGURED' NOT NULL,
	"config_version" bigint DEFAULT 0 NOT NULL,
	"display_name" text NOT NULL,
	"mode" text NOT NULL,
	"admission_paused" boolean DEFAULT false NOT NULL,
	"timezone" text DEFAULT 'Europe/Warsaw' NOT NULL,
	"voice_phone" text,
	"voice_profile_ref" text,
	"agent_ref" text,
	"agent_profile_ref" text,
	"calendar_ref" text,
	"calendar_profile_ref" text,
	"employee_phone" text,
	"sms_profile_ref" text,
	"max_ai_seconds" integer DEFAULT 180 NOT NULL,
	"minimum_lead_minutes" integer DEFAULT 60 NOT NULL,
	"horizon_days" integer DEFAULT 14 NOT NULL,
	"slot_step_minutes" integer DEFAULT 30 NOT NULL,
	"buffer_minutes" integer DEFAULT 0 NOT NULL,
	"close_on_public_holidays" boolean DEFAULT true NOT NULL,
	"allowed_contact_countries" text[],
	"schedule" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"offboarded_at" timestamp with time zone,
	"erase_after" timestamp with time zone,
	CONSTRAINT "tenant_lifecycle" CHECK ("tenant_config"."lifecycle" IN ('CONFIGURED', 'OFFBOARDING')),
	CONSTRAINT "tenant_config_version" CHECK ("tenant_config"."config_version" >= 0),
	CONSTRAINT "tenant_display_name" CHECK (char_length(btrim("tenant_config"."display_name")) BETWEEN 1 AND 160),
	CONSTRAINT "tenant_mode" CHECK ("tenant_config"."mode" IN ('CALENDAR', 'RELAY')),
	CONSTRAINT "tenant_timezone" CHECK ("tenant_config"."timezone" = 'Europe/Warsaw'),
	CONSTRAINT "tenant_voice_phone" CHECK ("tenant_config"."voice_phone" ~ '^[+][1-9][0-9]{1,14}$'),
	CONSTRAINT "tenant_voice_profile" CHECK ("tenant_config"."voice_profile_ref" ~ '^[a-z][a-z0-9_-]{0,63}$'),
	CONSTRAINT "tenant_agent_ref" CHECK (char_length(btrim("tenant_config"."agent_ref")) BETWEEN 1 AND 200),
	CONSTRAINT "tenant_agent_profile" CHECK ("tenant_config"."agent_profile_ref" ~ '^[a-z][a-z0-9_-]{0,63}$'),
	CONSTRAINT "tenant_calendar_ref" CHECK (char_length(btrim("tenant_config"."calendar_ref")) BETWEEN 1 AND 1024 AND "tenant_config"."calendar_ref" <> 'primary'),
	CONSTRAINT "tenant_calendar_profile" CHECK ("tenant_config"."calendar_profile_ref" ~ '^[a-z][a-z0-9_-]{0,63}$'),
	CONSTRAINT "tenant_employee_phone" CHECK ("tenant_config"."employee_phone" ~ '^[+][1-9][0-9]{1,14}$'),
	CONSTRAINT "tenant_sms_profile" CHECK ("tenant_config"."sms_profile_ref" ~ '^[a-z][a-z0-9_-]{0,63}$'),
	CONSTRAINT "tenant_ai_limit" CHECK ("tenant_config"."max_ai_seconds" BETWEEN 1 AND 3600),
	CONSTRAINT "tenant_lead" CHECK ("tenant_config"."minimum_lead_minutes" BETWEEN 0 AND 10080),
	CONSTRAINT "tenant_horizon" CHECK ("tenant_config"."horizon_days" BETWEEN 1 AND 365),
	CONSTRAINT "tenant_slot_step" CHECK ("tenant_config"."slot_step_minutes" BETWEEN 1 AND 1440),
	CONSTRAINT "tenant_buffer" CHECK ("tenant_config"."buffer_minutes" BETWEEN 0 AND 1440),
	CONSTRAINT "tenant_countries" CHECK (cardinality("tenant_config"."allowed_contact_countries") BETWEEN 1 AND 249),
	CONSTRAINT "tenant_voice_pair" CHECK (("tenant_config"."voice_phone" IS NULL) = ("tenant_config"."voice_profile_ref" IS NULL)),
	CONSTRAINT "tenant_agent_pair" CHECK (("tenant_config"."agent_ref" IS NULL) = ("tenant_config"."agent_profile_ref" IS NULL)),
	CONSTRAINT "tenant_calendar_pair" CHECK (("tenant_config"."calendar_ref" IS NULL) = ("tenant_config"."calendar_profile_ref" IS NULL)),
	CONSTRAINT "tenant_erasure" CHECK (("tenant_config"."lifecycle" = 'CONFIGURED' AND "tenant_config"."offboarded_at" IS NULL AND "tenant_config"."erase_after" IS NULL)
    OR ("tenant_config"."lifecycle" = 'OFFBOARDING' AND "tenant_config"."offboarded_at" IS NOT NULL AND "tenant_config"."erase_after" IS NOT NULL
      AND "tenant_config"."erase_after" = "tenant_config"."offboarded_at" + interval '336 hours')),
	CONSTRAINT "tenant_schedule" CHECK (jsonb_typeof("tenant_config"."schedule") = 'object'
    AND "tenant_config"."schedule" ?& ARRAY['schema_version', 'weekly', 'exceptions']
    AND "tenant_config"."schedule" - ARRAY['schema_version', 'weekly', 'exceptions'] = '{}'::jsonb
    AND "tenant_config"."schedule"->'schema_version' = '1'::jsonb
    AND jsonb_typeof("tenant_config"."schedule"->'weekly') = 'object'
    AND jsonb_typeof("tenant_config"."schedule"->'exceptions') = 'array')
);
--> statement-breakpoint
CREATE TABLE "tenant_create_keys" (
	"key_digest" "bytea" PRIMARY KEY NOT NULL,
	"tenant_id" uuid,
	"state" text NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "create_key_tenant_identity" UNIQUE("tenant_id"),
	CONSTRAINT "create_key_digest" CHECK (octet_length("tenant_create_keys"."key_digest") = 32),
	CONSTRAINT "create_key_state" CHECK ("tenant_create_keys"."state" IN ('CREATED', 'RETIRED')),
	CONSTRAINT "create_key_time" CHECK (isfinite("tenant_create_keys"."first_seen_at")),
	CONSTRAINT "create_key_retention" CHECK ("tenant_create_keys"."expires_at" = "tenant_create_keys"."first_seen_at" + interval '168 hours'),
	CONSTRAINT "create_key_shape" CHECK (("tenant_create_keys"."state" = 'CREATED' AND "tenant_create_keys"."tenant_id" IS NOT NULL) OR ("tenant_create_keys"."state" = 'RETIRED' AND "tenant_create_keys"."tenant_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "tenants" (
	"id" uuid PRIMARY KEY NOT NULL
);
--> statement-breakpoint
ALTER TABLE "admin_actions" ADD CONSTRAINT "admin_actions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_gates" ADD CONSTRAINT "booking_gates_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_gates" ADD CONSTRAINT "booking_gate_operation_fk" FOREIGN KEY ("tenant_id","call_id","operation_id","operation_kind","operation_expires_at") REFERENCES "public"."operations"("tenant_id","call_id","operation_id","kind","expires_at") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_recovery_checks" ADD CONSTRAINT "booking_recovery_checks_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_recovery_checks" ADD CONSTRAINT "booking_check_operation_fk" FOREIGN KEY ("tenant_id","call_id","operation_id","operation_kind","operation_expires_at") REFERENCES "public"."operations"("tenant_id","call_id","operation_id","kind","expires_at") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_gates" ADD CONSTRAINT "call_gates_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_gates" ADD CONSTRAINT "call_gate_session_fk" FOREIGN KEY ("tenant_id","call_id") REFERENCES "public"."call_sessions"("tenant_id","call_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_sessions" ADD CONSTRAINT "call_sessions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_sessions" ADD CONSTRAINT "call_audit_fk" FOREIGN KEY ("tenant_id","audit_id") REFERENCES "public"."audit_logs"("tenant_id","audit_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_sessions" ADD CONSTRAINT "call_primary_operation_fk" FOREIGN KEY ("tenant_id","call_id","primary_operation_id","primary_operation_kind") REFERENCES "public"."operations"("tenant_id","call_id","operation_id","kind") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operations" ADD CONSTRAINT "operation_session_fk" FOREIGN KEY ("tenant_id","call_id","expires_at") REFERENCES "public"."call_sessions"("tenant_id","call_id","expires_at") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operations" ADD CONSTRAINT "operation_parent_fk" FOREIGN KEY ("tenant_id","call_id","parent_operation_id","parent_kind") REFERENCES "public"."operations"("tenant_id","call_id","operation_id","kind") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pilot_usage" ADD CONSTRAINT "pilot_usage_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "services" ADD CONSTRAINT "services_tenant_id_tenant_config_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant_config"("tenant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "technical_alerts" ADD CONSTRAINT "technical_alerts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_config" ADD CONSTRAINT "tenant_config_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_create_keys" ADD CONSTRAINT "tenant_create_keys_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "admin_actions_expiry" ON "admin_actions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "audit_logs_tenant_page" ON "audit_logs" USING btree ("tenant_id","audit_id");--> statement-breakpoint
CREATE INDEX "audit_logs_expiry" ON "audit_logs" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "booking_recovery_checks_expiry" ON "booking_recovery_checks" USING btree ("valid_until");--> statement-breakpoint
CREATE UNIQUE INDEX "one_unfinished_ai_per_tenant" ON "call_sessions" USING btree ("tenant_id") WHERE "call_sessions"."ai_state" IN ('ADMITTED', 'ACTIVE', 'END_UNCONFIRMED');--> statement-breakpoint
CREATE UNIQUE INDEX "one_session_per_audit" ON "call_sessions" USING btree ("tenant_id","audit_id") WHERE "call_sessions"."audit_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "unsettled_usage_per_tenant" ON "call_sessions" USING btree ("tenant_id") WHERE "call_sessions"."ai_state" = 'ENDED' AND "call_sessions"."usage_state" = 'PENDING';--> statement-breakpoint
CREATE INDEX "call_sessions_expiry" ON "call_sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "one_primary_claim_per_call" ON "operations" USING btree ("tenant_id","call_id") WHERE "operations"."kind" IN ('BOOKING', 'RELAY_SMS') AND "operations"."status" IN ('PENDING', 'UNCERTAIN', 'COMPLETED');--> statement-breakpoint
CREATE UNIQUE INDEX "one_notification_per_booking" ON "operations" USING btree ("parent_operation_id") WHERE "operations"."kind" = 'BOOKING_SMS';--> statement-breakpoint
CREATE INDEX "operations_expiry" ON "operations" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "technical_alerts_ready" ON "technical_alerts" USING btree ("tenant_id","alert_id") WHERE "technical_alerts"."state" = 'READY';--> statement-breakpoint
CREATE INDEX "technical_alerts_expiry" ON "technical_alerts" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_voice_binding" ON "tenant_config" USING btree ("voice_phone") WHERE "tenant_config"."voice_phone" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_agent_binding" ON "tenant_config" USING btree ("agent_ref") WHERE "tenant_config"."agent_ref" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_calendar_binding" ON "tenant_config" USING btree ("calendar_ref") WHERE "tenant_config"."calendar_ref" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tenant_config_erasure" ON "tenant_config" USING btree ("erase_after") WHERE "tenant_config"."lifecycle" = 'OFFBOARDING';--> statement-breakpoint
CREATE INDEX "tenant_create_keys_expiry" ON "tenant_create_keys" USING btree ("expires_at");