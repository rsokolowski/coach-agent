CREATE TABLE "workbook_notes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"goal_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"note" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "goal_workbook" ADD COLUMN "last_compacted_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "workbook_notes_goal_created_idx" ON "workbook_notes" USING btree ("goal_id","created_at");--> statement-breakpoint
UPDATE "goal_workbook" SET "last_compacted_at" = now() WHERE "last_compacted_at" IS NULL;