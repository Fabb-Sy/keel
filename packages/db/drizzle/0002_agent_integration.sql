-- Keep the live upgrade bounded. Drizzle applies migration statements in a transaction.
SET LOCAL lock_timeout = '750ms';
--> statement-breakpoint
SET LOCAL statement_timeout = '2s';
--> statement-breakpoint
-- Agent integration (expand-only, idempotent). Safe on a database where an earlier seed already
-- created sis.seed_ownership itself, and on a fresh one.
--
-- 1. sis.seed_ownership becomes a managed table, in exactly the shape the seed writer created.
CREATE TABLE IF NOT EXISTS "sis"."seed_ownership" (
	"table_name" text NOT NULL,
	"row_id" uuid NOT NULL,
	"row_hash" bytea NOT NULL,
	CONSTRAINT "seed_ownership_pkey" PRIMARY KEY("table_name","row_id")
);
--> statement-breakpoint
-- 2. Sales follow-up leads (synthetic only).
CREATE TABLE IF NOT EXISTS "sis"."leads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"external_ref" text,
	"display_name" text NOT NULL,
	"course_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"chat_id" text NOT NULL,
	"phone_e_164" text,
	"email" text,
	"locale" text DEFAULT 'id-ID' NOT NULL,
	"timezone" text DEFAULT 'Asia/Jakarta' NOT NULL,
	"consent_granted_at" timestamp with time zone,
	"consent_revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"booked_at" timestamp with time zone,
	"followed_up_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "leads_external_ref" UNIQUE("external_ref"),
	CONSTRAINT "leads_channel_chat" UNIQUE("channel","chat_id"),
	CONSTRAINT "leads_channel_check" CHECK (channel in ('web', 'telegram', 'whatsapp')),
	CONSTRAINT "leads_consent_order_check" CHECK (consent_revoked_at is null or (consent_granted_at is not null and consent_revoked_at >= consent_granted_at)),
	CONSTRAINT "leads_course_id_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "sis"."courses"("id") ON DELETE restrict ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "leads_course_created_idx" ON "sis"."leads" USING btree ("course_id","created_at");
--> statement-breakpoint
-- 3. Adult contact verification (FR-26a). Minors keep using sis.guardians.verified_at.
ALTER TABLE "sis"."students" ADD COLUMN IF NOT EXISTS "contact_verified_at" timestamp with time zone;
--> statement-breakpoint
-- Video platform of a session, for the schedule a student may look up.
ALTER TABLE "sis"."sessions" ADD COLUMN IF NOT EXISTS "platform" text;
--> statement-breakpoint
-- Enforce the check on writes without scanning existing sessions under ACCESS EXCLUSIVE.
DO $$
BEGIN
  ALTER TABLE "sis"."sessions" ADD CONSTRAINT "sessions_platform_check"
    CHECK (platform is null or platform in ('zoom', 'google_meet')) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END
$$;
--> statement-breakpoint
-- Seed ownership digests cover every column (to_jsonb(row)). Re-stamp digests that still match
-- the row as it was before the new columns, so an unedited seeded row stays owned and an operator
-- edit made before this migration is still detected. Digests use UTC, like the seed writer.
DO $$
DECLARE
  previous_zone text := current_setting('TimeZone');
BEGIN
  PERFORM set_config('TimeZone', 'UTC', true);
  UPDATE "sis"."seed_ownership" o
  SET row_hash = sha256(convert_to(to_jsonb(s.*)::text, 'UTF8'))
  FROM "sis"."students" s
  WHERE s.contact_verified_at IS NULL AND o.table_name = 'students' AND o.row_id = s.id
    AND o.row_hash = sha256(convert_to((to_jsonb(s.*) - 'contact_verified_at')::text, 'UTF8'));
  UPDATE "sis"."seed_ownership" o
  SET row_hash = sha256(convert_to(to_jsonb(s.*)::text, 'UTF8'))
  FROM "sis"."sessions" s
  WHERE s.platform IS NULL AND o.table_name = 'sessions' AND o.row_id = s.id
    AND o.row_hash = sha256(convert_to((to_jsonb(s.*) - 'platform')::text, 'UTF8'));
  PERFORM set_config('TimeZone', previous_zone, true);
END
$$;
