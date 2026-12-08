CREATE TABLE "exercise_videos" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"name_pl" text NOT NULL,
	"description_pl" text,
	"video_url" text,
	"video_title" text,
	"video_author" text,
	"demo_start_sec" integer DEFAULT 0 NOT NULL,
	"verified" boolean DEFAULT false NOT NULL,
	"research_status" text DEFAULT 'pending' NOT NULL,
	"research_attempts" integer DEFAULT 0 NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "exercise_videos_slug_uq" ON "exercise_videos" USING btree ("slug");--> statement-breakpoint
INSERT INTO "exercise_videos"
  ("slug","name_pl","description_pl","video_url","video_title","video_author",
   "demo_start_sec","verified","research_status","research_attempts",
   "created_by","created_at","updated_at")
SELECT DISTINCT ON (s.slug)
  s.slug, s.name, s.description_pl, s.video_url, s.video_title, s.video_author,
  s.demo_start_sec, s.verified, s.research_status, s.research_attempts,
  s.user_id, s.created_at, s.updated_at
FROM (
  SELECT trim(both '-' from substring(trim(both '-' from regexp_replace(translate(normalize(e.name, NFC), 'ąćęłńóśźż', 'acelnoszz'), '[^a-z0-9]+', '-', 'g')) for 100)) AS slug,
         e.*
  FROM "exercises" e
) s
WHERE s.slug <> ''
ORDER BY s.slug, s.verified DESC, (s.research_status = 'done') DESC, (s.research_status = 'pending') DESC, s.updated_at DESC;
