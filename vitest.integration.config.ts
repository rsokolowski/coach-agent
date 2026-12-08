import { defineConfig } from 'vitest/config';
import path from 'node:path';

// The REAL-Postgres integration suite (Task G1). SEPARATE from the fast, fully-mocked
// `pnpm test` (vitest.config.ts) — this one needs Docker (Testcontainers) and is slower,
// so it is NOT in the default include globs. Run it with `pnpm test:integration`.
//
// globalSetup starts an ephemeral postgres:16-alpine, migrates it, and sets
// process.env.DATABASE_URL to the container URI BEFORE any test file (hence before
// @/server/db/client) is imported. `pool: 'forks'` + a single non-parallel worker keeps
// every test on ONE process that inherits that env and shares one connection pool against
// the container (no cross-worker races on a shared DB; serialized for deterministic reads).
export default defineConfig({
  test: {
    environment: 'node',
    globals: false,
    include: ['tests/integration/**/*.itest.ts'],
    globalSetup: ['./tests/integration/global-setup.ts'],
    pool: 'forks',
    fileParallelism: false,
    maxWorkers: 1,
    // Container start + migrations can take a while on a cold image pull / WSL2.
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
});
