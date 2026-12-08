/**
 * Print the test stack's cumulative LLM spend — a budget guard polled between browser
 * UX-test runs (the test stack hits the REAL LLM). Connects with plain `pg` via
 * DATABASE_URL (same pattern as scripts/migrate.ts), sums llm_calls.cost_usd, and prints
 * one line: "llm_calls: <count> calls, $<total> total".
 *
 * Usage (see package.json): pnpm test-stack:cost
 */
import 'dotenv/config';
import { Pool } from 'pg';

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');

  const pool = new Pool({ connectionString: url, max: 1 });
  try {
    const res = await pool.query<{ calls: string; total: string }>(
      `SELECT count(*)::bigint AS calls, COALESCE(sum(cost_usd), 0) AS total FROM llm_calls`,
    );
    const calls = Number(res.rows[0]?.calls ?? 0);
    const total = Number(res.rows[0]?.total ?? 0);
    console.log(`llm_calls: ${calls} calls, $${total.toFixed(4)} total`);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
