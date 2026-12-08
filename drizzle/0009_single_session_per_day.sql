DROP INDEX "plan_items_goal_date_ord_idx";--> statement-breakpoint
-- The old model allowed multiple plan_items per (goal, day) via ordinal_in_day, so the
-- UNIQUE index below could fail on any pre-existing duplicate. Collapse each day to one
-- row first, keeping the most meaningful: a finalized session over a draft/planned, then
-- the most recently completed/created. No-op on a clean DB.
DELETE FROM "plan_items" WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id", row_number() OVER (
      PARTITION BY "goal_id", "planned_date"
      ORDER BY ("status" = 'done') DESC, "completed_at" DESC NULLS LAST, "created_at" DESC, "id" DESC
    ) AS rn
    FROM "plan_items"
  ) ranked WHERE rn > 1
);--> statement-breakpoint
CREATE UNIQUE INDEX "plan_items_goal_date_uq" ON "plan_items" USING btree ("goal_id","planned_date");--> statement-breakpoint
ALTER TABLE "plan_items" DROP COLUMN "ordinal_in_day";