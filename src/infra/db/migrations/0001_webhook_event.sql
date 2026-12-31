CREATE TYPE "public"."webhook_source" AS ENUM('example');--> statement-breakpoint
CREATE TABLE "webhook_event" (
	"id" text PRIMARY KEY DEFAULT ('whe_' || uuidv7()) NOT NULL,
	"source" "webhook_source" NOT NULL,
	"event_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "webhook_event_source_event_id" UNIQUE("source","event_id"),
	CONSTRAINT "webhook_event_id_format" CHECK ("webhook_event"."id" ~ '^whe_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
);
