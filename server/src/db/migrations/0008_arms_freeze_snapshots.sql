CREATE TABLE "arms_freeze_snapshots" (
	"frozen_at" text PRIMARY KEY NOT NULL,
	"payload" jsonb NOT NULL,
	"payload_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
