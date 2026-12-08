CREATE TABLE "user_state" (
	"user_id" text PRIMARY KEY NOT NULL,
	"selected_goal_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "goals" ADD COLUMN "last_activity_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
UPDATE "goals" SET "last_activity_at" = GREATEST(
  "started_at",
  COALESCE((SELECT MAX(pi."completed_at") FROM "plan_items" pi WHERE pi."goal_id" = "goals"."id"), "started_at")
);--> statement-breakpoint
ALTER TABLE "user_state" ADD CONSTRAINT "user_state_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_state" ADD CONSTRAINT "user_state_selected_goal_id_goals_id_fk" FOREIGN KEY ("selected_goal_id") REFERENCES "public"."goals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "goals_user_lastactivity_idx" ON "goals" USING btree ("user_id","last_activity_at");--> statement-breakpoint
CREATE UNIQUE INDEX "goals_one_draft_per_user" ON "goals" USING btree ("user_id") WHERE "goals"."status" = 'draft';