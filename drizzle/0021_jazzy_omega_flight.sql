CREATE TABLE "clip_analysis" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"clip_id" uuid NOT NULL,
	"question" text NOT NULL,
	"analysis" text NOT NULL,
	"highlights" jsonb NOT NULL,
	"fps" integer,
	"model" text NOT NULL,
	"cost_usd" numeric(10, 4) DEFAULT '0' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "clips" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"goal_id" uuid,
	"status" text DEFAULT 'draft' NOT NULL,
	"caption" text,
	"mime" text NOT NULL,
	"bytes" integer NOT NULL,
	"duration_sec" integer,
	"width" integer,
	"height" integer,
	"exercise" text,
	"segment_start" integer,
	"segment_end" integer,
	"angle" text,
	"angle_note" text,
	"motion" text,
	"observations" jsonb,
	"watched_at" timestamp with time zone,
	"watcher_model" text,
	"gemini_file_name" text,
	"gemini_file_uri" text,
	"gemini_file_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "photos" ADD COLUMN "source_clip_id" uuid;--> statement-breakpoint
ALTER TABLE "clip_analysis" ADD CONSTRAINT "clip_analysis_clip_id_clips_id_fk" FOREIGN KEY ("clip_id") REFERENCES "public"."clips"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clips" ADD CONSTRAINT "clips_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "clip_analysis_clip_created_idx" ON "clip_analysis" USING btree ("clip_id","created_at");--> statement-breakpoint
CREATE INDEX "clips_user_created_idx" ON "clips" USING btree ("user_id","created_at");