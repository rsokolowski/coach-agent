ALTER TABLE "agent_jobs" ADD COLUMN "activity_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD COLUMN "activity_phase" text;