import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');

declare global {
  // eslint-disable-next-line no-var
  var __pgPool: Pool | undefined;
}

// Pool sizing for the bounded-concurrency runner (JOB_CONCURRENCY=5). Pinned budget: up to 5
// exec-lock connections (one held for each same-user-serialized job's whole lifetime) + 1 LISTEN
// connection (the turn listener in jobs/notify.ts) = 6. On top: up to 5 active agent loops
// issuing queries + SSE turn pollers + page loads. 10 was fine single-lane; with 5 jobs in
// flight the 6 pinned conns alone could starve everything else, so 20.
export const pool = globalThis.__pgPool ?? new Pool({ connectionString: url, max: 20 });
if (process.env.NODE_ENV !== 'production') globalThis.__pgPool = pool;

export const db = drizzle(pool, { schema });
export type DB = typeof db;
