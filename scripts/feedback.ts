import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';

// Minimal feedback puller (spec: "Pull script"). Usage:
//   pnpm feedback            list status='new' items, dump screenshots to tmp
//   pnpm feedback --all      include processed items
//   pnpm feedback:done <id...>   mark items processed
async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const pool = new Pool({ connectionString: url, max: 1 });
  const args = process.argv.slice(2);

  if (args[0] === 'done') {
    const ids = args.slice(1);
    if (ids.length === 0) throw new Error('usage: pnpm feedback:done <id...>');
    const res = await pool.query(
      `UPDATE feedback SET status = 'processed' WHERE id = ANY($1::uuid[]) RETURNING id`,
      [ids],
    );
    console.log(`marked ${res.rowCount ?? 0} item(s) processed`);
  } else {
    const all = args.includes('--all');
    const res = await pool.query(
      `SELECT f.id, f.text, f.url, f.viewport, f.user_agent, f.status, f.created_at,
              u.email, octet_length(f.screenshot) AS screenshot_bytes, f.screenshot
       FROM feedback f JOIN "user" u ON u.id = f.user_id
       ${all ? '' : `WHERE f.status = 'new'`}
       ORDER BY f.created_at ASC`,
    );
    const outDir = join(tmpdir(), 'fitness-feedback');
    mkdirSync(outDir, { recursive: true });
    for (const r of res.rows) {
      console.log(`--- ${r.id} [${r.status}]`);
      console.log(`date: ${r.created_at.toISOString()}  user: ${r.email}`);
      console.log(`url: ${r.url}  viewport: ${r.viewport}`);
      console.log(`ua: ${r.user_agent}`);
      if (r.screenshot) {
        const file = join(outDir, `${r.id}.png`);
        writeFileSync(file, r.screenshot);
        console.log(`screenshot: ${file} (${r.screenshot_bytes} bytes)`);
      } else {
        console.log('screenshot: none');
      }
      console.log(`text:\n${r.text}\n`);
    }
    console.log(`${res.rowCount ?? 0} item(s)`);
  }
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
