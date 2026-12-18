CREATE SCHEMA "app";
--> statement-breakpoint
CREATE SCHEMA "sis";
--> statement-breakpoint
CREATE TABLE "app"."conversation_controls" (
	"conversation_id" text PRIMARY KEY NOT NULL,
	"channel" text NOT NULL,
	"chat_id" text NOT NULL,
	"mode" text DEFAULT 'agent' NOT NULL,
	"set_by" text,
	"reason" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_controls_mode_check" CHECK (mode in ('agent', 'human')),
	CONSTRAINT "conversation_controls_channel_check" CHECK (channel in ('web', 'telegram', 'whatsapp'))
);
--> statement-breakpoint
CREATE TABLE "app"."cost_entries" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "app"."cost_entries_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"agent" text NOT NULL,
	"prompt_version" text,
	"budget_slice" text,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"purpose" text NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"cost_micros" bigint DEFAULT 0 NOT NULL,
	"latency_ms" integer,
	"outcome" text NOT NULL,
	"workflow_id" text,
	"trace_id" text
);
--> statement-breakpoint
CREATE TABLE "app"."inbox_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel" text NOT NULL,
	"account_id" text NOT NULL,
	"event_key" text NOT NULL,
	"chat_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"provider_message_id" text NOT NULL,
	"sender_id" text NOT NULL,
	"body" text,
	"payload" jsonb,
	"dispatch_state" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"dispatched_at" timestamp with time zone,
	CONSTRAINT "inbox_events_channel_account_event_key" UNIQUE("channel","account_id","event_key"),
	CONSTRAINT "inbox_events_channel_check" CHECK (channel in ('web', 'telegram', 'whatsapp')),
	CONSTRAINT "inbox_events_dispatch_state_check" CHECK (dispatch_state in ('dispatched', 'skipped_suppressed', 'skipped_human', 'held_for_drain'))
);
--> statement-breakpoint
CREATE TABLE "app"."ingest_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"cursor" jsonb,
	"error" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ingest_jobs_state_check" CHECK (state in ('queued', 'running', 'paused', 'completed', 'failed', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "app"."kb_chunks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"document_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"section" text NOT NULL,
	"content" text NOT NULL,
	"token_count" integer,
	"content_hash" text,
	"embedding" real[],
	"embedding_model" text,
	"content_tsv" "tsvector" GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kb_chunks_document_ordinal" UNIQUE("document_id","ordinal"),
	CONSTRAINT "kb_chunks_embedding_dimensions_check" CHECK (embedding is null or (array_length(embedding, 1) = 768 and embedding_model is not null))
);
--> statement-breakpoint
CREATE TABLE "app"."kb_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"doc_key" text NOT NULL,
	"path" text NOT NULL,
	"title" text NOT NULL,
	"owner" text,
	"audience" text DEFAULT 'public' NOT NULL,
	"status" text DEFAULT 'published' NOT NULL,
	"lang" text,
	"effective_date" date,
	"review_date" date,
	"expiry_date" date,
	"content_hash" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kb_documents_doc_key" UNIQUE("doc_key"),
	CONSTRAINT "kb_documents_path" UNIQUE("path"),
	CONSTRAINT "kb_documents_audience_check" CHECK (audience in ('public', 'staff'))
);
--> statement-breakpoint
CREATE TABLE "app"."outbox_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"channel" text NOT NULL,
	"account_id" text NOT NULL,
	"chat_id" text NOT NULL,
	"conversation_id" text,
	"body" text NOT NULL,
	"purpose" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempt_id" uuid,
	"claimed_at" timestamp with time zone,
	"provider_message_id" text,
	"delivery_status" text,
	"reason" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbox_messages_key" UNIQUE("key"),
	CONSTRAINT "outbox_messages_channel_check" CHECK (channel in ('web', 'telegram', 'whatsapp')),
	CONSTRAINT "outbox_messages_state_check" CHECK (state in ('pending', 'sending', 'sent', 'failed', 'cancelled', 'unknown'))
);
--> statement-breakpoint
CREATE TABLE "app"."pending_actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_key" text NOT NULL,
	"kind" text NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"subject_ref" text,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pending_actions_business_key" UNIQUE("business_key"),
	CONSTRAINT "pending_actions_state_check" CHECK (state in ('open', 'approved', 'rejected', 'expired', 'completed', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "app"."runtime_flags" (
	"name" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"release" text,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app"."status_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel" text NOT NULL,
	"provider_message_id" text NOT NULL,
	"status" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"outbox_key" text,
	"payload" jsonb,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "status_events_dedup" UNIQUE("channel","provider_message_id","status","occurred_at"),
	CONSTRAINT "status_events_channel_check" CHECK (channel in ('web', 'telegram', 'whatsapp')),
	CONSTRAINT "status_events_status_check" CHECK (status in ('sent', 'delivered', 'read', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "app"."suppressions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel" text NOT NULL,
	"chat_id" text NOT NULL,
	"reason" text NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "suppressions_channel_chat" UNIQUE("channel","chat_id"),
	CONSTRAINT "suppressions_channel_check" CHECK (channel in ('web', 'telegram', 'whatsapp'))
);
--> statement-breakpoint
CREATE TABLE "app"."usage_counters" (
	"counter" text NOT NULL,
	"period" text NOT NULL,
	"value" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_counters_pk" PRIMARY KEY("counter","period")
);
--> statement-breakpoint
CREATE TABLE "sis"."attendance" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"student_id" uuid NOT NULL,
	"status" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attendance_session_student" UNIQUE("session_id","student_id"),
	CONSTRAINT "attendance_status_check" CHECK (status in ('present', 'absent', 'excused'))
);
--> statement-breakpoint
CREATE TABLE "sis"."bookings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"student_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"status" text DEFAULT 'booked' NOT NULL,
	"booked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bookings_student_session" UNIQUE("student_id","session_id"),
	CONSTRAINT "bookings_status_check" CHECK (status in ('booked', 'rescheduled', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "sis"."consents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"channel" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"source" text NOT NULL,
	"evidence" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "consents_subject_type_check" CHECK (subject_type in ('student', 'guardian')),
	CONSTRAINT "consents_purpose_check" CHECK (purpose in ('service_messages', 'retention_outreach', 'sales_followup'))
);
--> statement-breakpoint
CREATE TABLE "sis"."courses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"level" text,
	"price_idr" integer NOT NULL,
	"session_count" integer NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "courses_code" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "sis"."guardians" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"student_id" uuid NOT NULL,
	"full_name" text NOT NULL,
	"relationship" text NOT NULL,
	"phone_e_164" text,
	"telegram_chat_id" text,
	"email" text,
	"preferred_channel" text,
	"is_primary" boolean DEFAULT false NOT NULL,
	"verified_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sis"."sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"course_id" uuid NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"tutor_name" text,
	"capacity" integer,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_status_check" CHECK (status in ('scheduled', 'held', 'cancelled')),
	CONSTRAINT "sessions_time_order_check" CHECK (ends_at > starts_at)
);
--> statement-breakpoint
CREATE TABLE "sis"."students" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"external_ref" text,
	"full_name" text NOT NULL,
	"preferred_name" text,
	"birth_date" date,
	"is_adult" boolean DEFAULT false NOT NULL,
	"phone_e_164" text,
	"telegram_chat_id" text,
	"email" text,
	"locale" text DEFAULT 'id-ID' NOT NULL,
	"timezone" text DEFAULT 'Asia/Jakarta' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"paused_until" date,
	"enrolled_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "students_external_ref" UNIQUE("external_ref"),
	CONSTRAINT "students_status_check" CHECK (status in ('active', 'paused', 'inactive'))
);
--> statement-breakpoint
ALTER TABLE "app"."kb_chunks" ADD CONSTRAINT "kb_chunks_document_id_kb_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "app"."kb_documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sis"."attendance" ADD CONSTRAINT "attendance_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "sis"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sis"."attendance" ADD CONSTRAINT "attendance_student_id_students_id_fk" FOREIGN KEY ("student_id") REFERENCES "sis"."students"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sis"."bookings" ADD CONSTRAINT "bookings_student_id_students_id_fk" FOREIGN KEY ("student_id") REFERENCES "sis"."students"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sis"."bookings" ADD CONSTRAINT "bookings_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "sis"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sis"."guardians" ADD CONSTRAINT "guardians_student_id_students_id_fk" FOREIGN KEY ("student_id") REFERENCES "sis"."students"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sis"."sessions" ADD CONSTRAINT "sessions_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "sis"."courses"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cost_entries_occurred_idx" ON "app"."cost_entries" USING btree ("occurred_at");--> statement-breakpoint
CREATE INDEX "cost_entries_agent_occurred_idx" ON "app"."cost_entries" USING btree ("agent","occurred_at");--> statement-breakpoint
CREATE INDEX "inbox_events_held_for_drain_idx" ON "app"."inbox_events" USING btree ("conversation_id","received_at","id") WHERE "app"."inbox_events"."dispatch_state" = 'held_for_drain';--> statement-breakpoint
CREATE INDEX "inbox_events_conversation_idx" ON "app"."inbox_events" USING btree ("conversation_id","received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ingest_jobs_one_active_per_source" ON "app"."ingest_jobs" USING btree ("source") WHERE "app"."ingest_jobs"."state" in ('queued', 'running', 'paused');--> statement-breakpoint
CREATE INDEX "kb_chunks_content_tsv_idx" ON "app"."kb_chunks" USING gin ("content_tsv");--> statement-breakpoint
CREATE INDEX "outbox_messages_state_claimed_idx" ON "app"."outbox_messages" USING btree ("state","claimed_at");--> statement-breakpoint
CREATE INDEX "outbox_messages_provider_message_idx" ON "app"."outbox_messages" USING btree ("channel","provider_message_id");--> statement-breakpoint
CREATE INDEX "pending_actions_open_deadline_idx" ON "app"."pending_actions" USING btree ("deadline_at") WHERE "app"."pending_actions"."state" = 'open';--> statement-breakpoint
CREATE INDEX "status_events_outbox_key_idx" ON "app"."status_events" USING btree ("outbox_key");--> statement-breakpoint
CREATE INDEX "attendance_student_recorded_idx" ON "sis"."attendance" USING btree ("student_id","recorded_at");--> statement-breakpoint
CREATE INDEX "bookings_session_idx" ON "sis"."bookings" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "consents_subject_idx" ON "sis"."consents" USING btree ("subject_type","subject_id","purpose");--> statement-breakpoint
CREATE INDEX "guardians_student_idx" ON "sis"."guardians" USING btree ("student_id");--> statement-breakpoint
CREATE INDEX "sessions_course_starts_idx" ON "sis"."sessions" USING btree ("course_id","starts_at");--> statement-breakpoint
CREATE INDEX "students_status_idx" ON "sis"."students" USING btree ("status");