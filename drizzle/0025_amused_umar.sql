ALTER TABLE "workbook_notes" ADD COLUMN "user_id" text;--> statement-breakpoint
UPDATE "workbook_notes" SET "user_id" = g."user_id" FROM "goals" g WHERE "workbook_notes"."goal_id" = g."id";--> statement-breakpoint
DELETE FROM "workbook_notes" WHERE "user_id" IS NULL;--> statement-breakpoint
ALTER TABLE "workbook_notes" ALTER COLUMN "user_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "workbook_notes" ADD CONSTRAINT "workbook_notes_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
