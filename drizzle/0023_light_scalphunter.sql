ALTER TABLE "agent_jobs" ADD COLUMN "heartbeat_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD COLUMN "attempt" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "turn_id" uuid;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "source_job_id" uuid;--> statement-breakpoint
ALTER TABLE "llm_calls" ADD COLUMN "turn_id" uuid;--> statement-breakpoint
ALTER TABLE "llm_calls" ADD COLUMN "attempt" integer;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_jobs_one_active_per_user" ON "agent_jobs" USING btree ("user_id") WHERE "agent_jobs"."status" in ('pending','running') and "agent_jobs"."type" = 'chat_turn';--> statement-breakpoint
CREATE UNIQUE INDEX "chat_messages_proactive_job_uq" ON "chat_messages" USING btree ("source_job_id") WHERE "chat_messages"."source" = 'proactive' and "chat_messages"."source_job_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "chat_messages_assistant_turn_uq" ON "chat_messages" USING btree ("turn_id") WHERE "chat_messages"."role" = 'assistant' and "chat_messages"."turn_id" is not null;