import 'dotenv/config';
import { Pool } from 'pg';

// One-off rollout helper (spec: "Rollout"): give definitive no_video rows another
// shot after a pipeline improvement, and rows stranded in 'failed' by infra/config
// errors another shot after the cause is fixed. updated_at is backdated past the
// reconciler's 5-minute staleness window so the next sweep picks them up immediately.
async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const pool = new Pool({ connectionString: url, max: 1 });
  const res = await pool.query(
    `UPDATE exercise_videos
     SET research_status = 'pending', research_attempts = 0,
         updated_at = now() - interval '10 minutes'
     WHERE research_status IN ('no_video', 'failed')
     RETURNING slug, name_pl`,
  );
  console.log(`re-queued ${res.rowCount ?? 0} videos`);
  for (const row of res.rows) console.log(`- ${row.name_pl} (${row.slug})`);
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
