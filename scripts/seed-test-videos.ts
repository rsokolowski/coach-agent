/**
 * Seed the test stack's exercise_videos with prod-shaped video data.
 *
 * Reads tests/fixtures/exercise_videos.jsonl (one JSON object per line) and UPSERTs each
 * row into exercise_videos keyed on the unique `slug`. Connects with plain `pg` via
 * DATABASE_URL (same pattern as scripts/migrate.ts) — deliberately NOT the Next server db
 * client, to avoid server-only import constraints. Idempotent: re-running updates in place.
 *
 * Usage (see package.json): pnpm test-stack:seed
 */
import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Pool } from 'pg';

const FIXTURE = path.resolve('tests/fixtures/exercise_videos.jsonl');

interface VideoRow {
  slug: string;
  name_pl: string;
  description_pl?: string | null;
  video_url?: string | null;
  video_title?: string | null;
  video_author?: string | null;
  demo_start_sec?: number | null;
  research_status?: string | null;
}

function asString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');

  let raw: string;
  try {
    raw = await readFile(FIXTURE, 'utf8');
  } catch {
    console.error(`fixture not found: ${FIXTURE}`);
    process.exit(1);
  }

  const rows: VideoRow[] = raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line, i) => {
      try {
        return JSON.parse(line) as VideoRow;
      } catch {
        throw new Error(`invalid JSON on line ${i + 1} of ${FIXTURE}`);
      }
    });

  if (rows.length === 0) {
    console.error(`no rows found in ${FIXTURE}`);
    process.exit(1);
  }

  const pool = new Pool({ connectionString: url, max: 1 });
  let inserted = 0;
  let updated = 0;
  try {
    for (const r of rows) {
      if (!r.slug || !r.name_pl) {
        throw new Error(`row missing required slug/name_pl: ${JSON.stringify(r)}`);
      }
      const res = await pool.query<{ inserted: boolean }>(
        `INSERT INTO exercise_videos
           (slug, name_pl, description_pl, video_url, video_title, video_author,
            demo_start_sec, research_status, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, 0), COALESCE($8, 'pending'), now())
         ON CONFLICT (slug) DO UPDATE SET
           name_pl = EXCLUDED.name_pl,
           description_pl = EXCLUDED.description_pl,
           video_url = EXCLUDED.video_url,
           video_title = EXCLUDED.video_title,
           video_author = EXCLUDED.video_author,
           demo_start_sec = EXCLUDED.demo_start_sec,
           research_status = EXCLUDED.research_status,
           updated_at = now()
         RETURNING (xmax = 0) AS inserted`,
        [
          r.slug,
          r.name_pl,
          asString(r.description_pl),
          asString(r.video_url),
          asString(r.video_title),
          asString(r.video_author),
          typeof r.demo_start_sec === 'number' ? r.demo_start_sec : null,
          asString(r.research_status),
        ],
      );
      if (res.rows[0]?.inserted) inserted++;
      else updated++;
    }
  } finally {
    await pool.end();
  }

  console.log(`seeded ${rows.length} videos (${inserted} inserted, ${updated} updated)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
