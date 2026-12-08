/**
 * Vitest globalSetup for the REAL-Postgres integration suite (G1).
 *
 * Mirrors scripts/e2e.ts's Testcontainers pattern: spin up an ephemeral
 * `postgres:16-alpine`, run the drizzle migrations against it, and export its
 * connection URI as DATABASE_URL so the test process's `@/server/db/client`
 * module-global `db`/`pool` connect to the container.
 *
 * CRITICAL ordering: `src/server/db/client.ts` reads `process.env.DATABASE_URL`
 * at module load and throws if it's unset. Setting it HERE (in globalSetup,
 * which runs before any test file is imported in the worker) is the only clean
 * way to point the real `db` at the container — the query functions use the
 * module-global `db`, so a client can't be injected per-test.
 *
 * The container is stopped in teardown (and Ryuk reaps it even on a crash).
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';

const BIN = (name: string) => path.resolve('node_modules/.bin', name);

let container: StartedPostgreSqlContainer | undefined;

function runMigrate(databaseUrl: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN('tsx'), ['scripts/migrate.ts'], {
      // dotenv/config in migrate.ts only loads `.env`; DATABASE_URL on process.env wins.
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`migrate exited with code ${code}`)),
    );
  });
}

async function startPostgres(): Promise<StartedPostgreSqlContainer> {
  // WSL2's host-port readiness probe occasionally times out on a healthy container; retry.
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await new PostgreSqlContainer('postgres:16-alpine').withStartupTimeout(120_000).start();
    } catch (err) {
      lastErr = err;
      console.warn(`[itest] postgres start failed (attempt ${attempt}/3); retrying...`);
    }
  }
  throw lastErr;
}

export async function setup(): Promise<void> {
  console.log('[itest] starting ephemeral postgres...');
  container = await startPostgres();
  const databaseUrl = container.getConnectionUri();
  console.log('[itest] applying migrations...');
  await runMigrate(databaseUrl);
  // The test process (and every test file it imports, incl. @/server/db/client) reads this.
  process.env.DATABASE_URL = databaseUrl;
}

export async function teardown(): Promise<void> {
  await container?.stop();
}
