/**
 * Isolated, leftover-free Playwright e2e runner.
 *
 * Spins up an ephemeral Postgres (Testcontainers — random host port, auto-reaped
 * by Ryuk even on crash), migrates it, launches the Next app on the host on an
 * OS-assigned free port with LLM_MOCK + dev-login forced on, then runs Playwright
 * against it. Everything is torn down on exit (including SIGINT/SIGTERM and the
 * Playwright failure path). The live "play" stack on :3000 is never touched: the app
 * uses an isolated build dir (NEXT_DIST_DIR) and an injected env that takes precedence
 * over any project .env.local, so this works in any checkout with zero setup.
 * (Docker must be running for Testcontainers.)
 *
 * Usage: `tsx scripts/e2e.ts [...playwright args]` (see package.json scripts).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';

// E2E config file. Carries mock/durableTurns/devLogin/adminEmails/VAPID-public/etc. so the
// harness only injects secrets + per-run paths below. Resolved to an absolute path because the
// config loader resolves CONFIG_FILE against the app process cwd, which isn't guaranteed to be
// the worktree root. The admin email the /admin gate trusts lives in this YAML's auth.adminEmails
// (pw-admin@example.test); admin-usage.spec.ts hardcodes the same literal — keep them in sync.
const E2E_CONFIG_FILE = path.resolve('config/app.e2e.yaml');

const APP_READY_TIMEOUT_MS = 120_000;
const APP_POLL_INTERVAL_MS = 500;
const APP_START_ATTEMPTS = 3;
const STOP_GRACE_MS = 5_000;

const BIN = (name: string) => path.resolve('node_modules/.bin', name);

// Cleanup runs exactly once, on the normal exit path AND on signals/uncaught errors.
const cleanups: Array<() => Promise<void> | void> = [];
let cleaned = false;
async function runCleanups() {
  if (cleaned) return;
  cleaned = true;
  for (const fn of cleanups.reverse()) {
    try {
      await fn();
    } catch (err) {
      console.error('[e2e] cleanup error:', err);
    }
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

// next dev forks workers; spawn detached and kill the whole process group so no
// worker survives holding the port.
function startApp(port: number, env: NodeJS.ProcessEnv, log: string[]): ChildProcess {
  const child = spawn(BIN('next'), ['dev', '--port', String(port), '--hostname', '127.0.0.1'], {
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const capture = (buf: Buffer) => {
    log.push(buf.toString());
    if (log.length > 200) log.splice(0, log.length - 200);
  };
  child.stdout?.on('data', capture);
  child.stderr?.on('data', capture);
  // A spawn failure (e.g. missing binary) emits 'error', not 'exit'; record it so
  // waitForApp's exit detection trips instead of burning the full ready timeout.
  child.on('error', (err) => capture(Buffer.from(`[spawn error] ${String(err)}\n`)));
  return child;
}

function stopApp(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    const pid = child.pid;
    if (child.exitCode !== null || child.signalCode !== null || !pid) return resolve();
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      return resolve();
    }
    // Escalate to SIGKILL if it doesn't exit within the grace period, but clear that
    // timer once it exits so it can't fire later against a since-reused PID (matters in
    // the retry loop, where main keeps running afterward).
    const killTimer = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }, STOP_GRACE_MS);
    child.once('exit', () => {
      clearTimeout(killTimer);
      resolve();
    });
  });
}

type ReadyResult = 'ready' | 'exited' | 'timeout';

async function waitForApp(baseUrl: string, child: ChildProcess): Promise<ReadyResult> {
  const deadline = Date.now() + APP_READY_TIMEOUT_MS;
  let exited = false;
  const markExited = () => {
    exited = true;
  };
  child.once('exit', markExited);
  child.once('error', markExited); // ENOENT etc. emit 'error' without 'exit'
  while (Date.now() < deadline) {
    if (exited) return 'exited';
    try {
      const res = await fetch(`${baseUrl}/login`, { redirect: 'manual' });
      // 2xx/3xx means the route compiled and is serving.
      if (res.status < 400) return 'ready';
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, APP_POLL_INTERVAL_MS));
  }
  return exited ? 'exited' : 'timeout';
}

function run(bin: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { env, stdio: 'inherit' });
    child.on('error', (err) => {
      console.error(`[e2e] failed to spawn ${bin}:`, err);
      resolve(1);
    });
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

// WSL2's host-port readiness probe occasionally times out on a healthy container;
// retry a couple of times. Failed attempts are reaped by Ryuk at process exit.
async function startPostgres(): Promise<StartedPostgreSqlContainer> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await new PostgreSqlContainer('postgres:16-alpine').withStartupTimeout(120_000).start();
    } catch (err) {
      lastErr = err;
      console.warn(`[e2e] postgres start failed (attempt ${attempt}/3); retrying...`);
    }
  }
  throw lastErr;
}

async function main(): Promise<number> {
  // 1. Ephemeral Postgres. start() resolves once it's accepting connections.
  console.log('[e2e] starting ephemeral postgres...');
  const pg = await startPostgres();
  cleanups.push(async () => {
    await pg.stop();
  });
  const databaseUrl = pg.getConnectionUri();

  // 2. Throwaway data dir for KB notes + photos (DATA_ROOT-driven, no /data needed on host).
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'fitness-e2e-'));
  cleanups.push(async () => {
    await rm(dataRoot, { recursive: true, force: true });
  });

  // 3. Migrate the fresh DB from this branch's migrations.
  console.log('[e2e] applying migrations...');
  const migrateCode = await run(BIN('tsx'), ['scripts/migrate.ts'], {
    ...process.env,
    DATABASE_URL: databaseUrl,
  });
  if (migrateCode !== 0) {
    console.error('[e2e] migration failed');
    return 1;
  }

  // 4. App env. Next still auto-loads a project .env.local if present, but @next/env
  // never overrides vars already set in process.env, so everything we inject here
  // wins — e2e always uses the ephemeral DB + mock LLM, never the dev config.
  const appEnv: NodeJS.ProcessEnv = {
    ...process.env,
    // The e2e YAML carries mock on, durable turns on, dev login on, the fixed admin email,
    // and the VAPID public key/subject. Only secrets + per-run paths stay in env below.
    CONFIG_FILE: E2E_CONFIG_FILE,
    DATABASE_URL: databaseUrl,
    DATA_ROOT: dataRoot,
    NEXT_DIST_DIR: '.next-e2e', // isolated build dir; see next.config.ts
    // Leave llm.mock.delayMs at the YAML default (20ms). Forcing 0 collapses the window some
    // chat specs rely on (e.g. asserting the user's text before the mock echo streams it back).
    AUTH_TRUST_HOST: 'true',
    AUTH_SECRET: 'e2e-fixed-test-secret-not-for-production',
    NEXT_TELEMETRY_DISABLED: '1',
    // VAPID private key is a server-only secret, so it stays in env (its public counterpart +
    // subject live in the YAML). A real, fixed base64url key — the e2e never actually subscribes
    // (the OS permission prompt is unreachable headless), so it only needs to be well-formed.
    VAPID_PRIVATE_KEY: 'XuNoGVf9NqrRpd0sjZYTEJuVKHUoN3qZefaf5fIdPb4', // gitleaks:allow (e2e-only test keypair, pairs with config/app.e2e.yaml)
  };
  // Force-clear our inherited Gemini key; LLM_MOCK is on in the YAML so it's never used, but
  // clearing it keeps validateRequiredSecrets honest about the mock path.
  delete appEnv.GEMINI_API_KEY;

  // 5. Launch the app on a free port, retrying only if it exits early (port race).
  let baseUrl = '';
  const appLog: string[] = [];
  for (let attempt = 1; attempt <= APP_START_ATTEMPTS; attempt++) {
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;
    appLog.length = 0;
    console.log(`[e2e] starting app on ${baseUrl} (attempt ${attempt}/${APP_START_ATTEMPTS})...`);
    const child = startApp(port, appEnv, appLog);
    const result = await waitForApp(baseUrl, child);
    if (result === 'ready') {
      cleanups.push(() => stopApp(child)); // only the ready child needs teardown registration
      break;
    }
    await stopApp(child); // free the port before the next probe
    if (result === 'timeout' || attempt === APP_START_ATTEMPTS) {
      console.error(`[e2e] app failed to become ready (${result}). Last output:\n${appLog.join('')}`);
      return 1;
    }
    console.warn('[e2e] app exited before ready (likely port race); retrying...');
  }
  console.log('[e2e] app ready; running playwright...');

  // 6. Playwright against the ephemeral app. E2E_BASE_URL makes the config skip its own webServer.
  const playwrightArgs = ['test', ...process.argv.slice(2)];
  return run(BIN('playwright'), playwrightArgs, {
    ...process.env,
    E2E_BASE_URL: baseUrl,
  });
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    void runCleanups().then(() => process.exit(130));
  });
}

main()
  .then(async (code) => {
    await runCleanups();
    process.exit(code);
  })
  .catch(async (err) => {
    console.error('[e2e] fatal:', err);
    await runCleanups();
    process.exit(1);
  });
