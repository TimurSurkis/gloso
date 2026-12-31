ALTER TABLE "call_sessions" ADD COLUMN "media_stream_name" text;--> statement-breakpoint
ALTER TABLE "call_sessions" ADD COLUMN "media_status_url" text;--> statement-breakpoint
ALTER TABLE "call_sessions" ADD CONSTRAINT "call_media_binding" CHECK (("call_sessions"."media_stream_name" IS NULL AND "call_sessions"."media_status_url" IS NULL
      AND ("call_sessions"."voice_runtime" IS DISTINCT FROM 'media-streams' OR "call_sessions"."provider_ai_ref" IS NULL))
    OR ("call_sessions"."voice_runtime" IS NOT DISTINCT FROM 'media-streams' AND "call_sessions"."provider_profile_ref" = 'twilio-ie1'
      AND "call_sessions"."provider_call_ref" IS NOT NULL AND "call_sessions"."provider_call_ref" ~* '^CA[0-9a-f]{32}$'
      AND "call_sessions"."provider_ai_ref" IS NOT NULL AND "call_sessions"."provider_ai_ref" ~* '^MZ[0-9a-f]{32}$'
      AND "call_sessions"."media_stream_name" IS NOT NULL AND "call_sessions"."media_stream_name" ~ '^gloso-[a-f0-9]{32}$'
      AND "call_sessions"."media_status_url" IS NOT NULL));