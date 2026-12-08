ALTER TABLE "photos" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "photos" ADD COLUMN "described_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "photos" ADD COLUMN "describer_model" text;