# E2E test isolation via Testcontainers — design

- **Date:** 2026-06-15
- **Status:** approved (brainstorm), pending implementation plan
- **Scope:** local developer tooling only. No runtime/app behavior change, no production change, no CI.

## Problem

Running the Playwright e2e suite today fights the live "play" dev stack on two axes:

1. **`LLM_MOCK` is a global, stateful toggle.** It's read from `.env.local` via compose's
   `env_file:`. Manual play needs `LLM_MOCK=false` (real Gemini); e2e needs `LLM_MOCK=true`.
   Flipping it means editing `.env.local` **and** `docker compose up -d app` (a plain restart
   does not re-read `env_file`). Run e2e with the mock off and you burn real Gemini tokens and
   fail every mock-specific assertion.
2. **One shared stack, fixed ports, one shared DB.** `compose.dev.yml` hardcodes the app to
   `127.0.0.1:3000` and Postgres to `127.0.0.1:15432`. Worktrees get distinct container names
   (compose project = directory) but still collide on those host ports. Playwright targets
   `localhost:3000` with `reuseExistingServer: true`, so a run silently tests whichever stack
   owns 3000 — possibly another worktree's code. e2e also writes its `pw-*@example.test` users
   and chat rows into the same DB used for manual validation, and reuses whatever schema that DB
   already has (drift risk across branches).

There is already half a path to isolation: `playwright.config.ts` honors an `E2E_BASE_URL`
override (and skips its own `webServer` when set), and `/api/dev/login` honors the `Host` header
so a non-default app port works. What's missing is a clean, leftover-free, collision-free way to
*bring up* an isolated test environment.

## Goals

- e2e runs in an environment fully isolated from the live play stack and from other worktrees.
- **No leftovers** after a run (containers, processes, data, ports all released).
- **No fixed ports** and no port-avoidance ritual to remember.
- **Fresh database every run**, schema rebuilt from this branch's migrations.
- The `LLM_MOCK` toggle disappears: the play stack stays `LLM_MOCK=false` permanently; the test
  environment is always mock. `.env.local` is never edited to run tests.

## Non-goals (YAGNI)

- No CI wiring (there is no CI; this is a local pre-merge gate).
- No change to vitest (already fully mocked, host-side, isolated).
- No change to the production deploy path or `compose.prod.yml`.
- No keeping the app *inside* a container for tests (see "Rejected alternatives").

## Approach

Run the **database in a Testcontainers-managed Postgres container** (random host port,
auto-reaped) and the **Next.js app as a host child process** (OS-assigned free port), both owned
by a single TypeScript orchestrator that Playwright runs through. The play stack
(`compose.dev.yml`) is untouched and keeps 3000/15432.

This is viable because the app has no hardcoded paths: `DATA_ROOT` (KB notes, photos) is
env-configurable (`src/server/kb/fs.ts`, `src/server/photos/fs.ts`), defaulting to
`<repo>/local-data`. Each run points it at a throwaway temp dir.

```
play stack   compose.dev.yml   :3000  :15432   LLM_MOCK=false   persistent  (untouched)
test env     scripts/e2e.ts    :ephem :ephem   LLM_MOCK=true    fresh/run   (ephemeral)
```

## Detailed design

### Orchestrator: `scripts/e2e.ts` (run via `tsx`)

Owns the entire ephemeral lifecycle. `pnpm test:e2e` becomes `tsx scripts/e2e.ts`; flags
(`--headed`, `--ui`, and any extra Playwright args) pass straight through to the spawned
`playwright test`.

Lifecycle:

1. **Start Postgres** via `@testcontainers/postgresql` (`PostgreSqlContainer`). Docker assigns a
   random free host port; read the connection URI with `getConnectionUri()`. The Testcontainers
   **Ryuk reaper** sidecar guarantees this container is removed when the orchestrator process
   exits — even on crash or `SIGKILL`.
2. **Migrate** the fresh DB: run the existing migration runner (`scripts/migrate.ts`) with
   `DATABASE_URL=<uri>`. Schema is rebuilt from this branch's migrations, every run.
3. **Throwaway data dir**: `mkdtemp` → `DATA_ROOT`. Isolates KB + photo filesystem state.
4. **Pick a free app port**: open `net.createServer().listen(0, '127.0.0.1')`, read the assigned
   port, close the probe. (Helper below.)
5. **Spawn the app** on the host on that port, in its own process group
   (`spawn(..., { detached: true })`), with a **fully self-contained env** — it never reads
   `.env.local` (which doesn't exist in a fresh worktree anyway), so e2e works in any checkout
   with zero env setup:
   - `LLM_MOCK=true`, `LLM_MOCK_DELAY_MS=0`
   - `AUTH_DEV_LOGIN=true`, `AUTH_TRUST_HOST=true`
   - `AUTH_SECRET` = a fixed test constant (sessions live only in the ephemeral DB)
   - `ADMIN_EMAILS=pw-admin@example.test` (the admin e2e test's fixed account)
   - `DATABASE_URL=<container uri>`, `DATA_ROOT=<temp dir>`, `NEXT_TELEMETRY_DISABLED=1`
   - `AUTH_ALLOWED_EMAILS_FILE` and `GEMINI_API_KEY` deleted from the inherited env (allow-all in
     dev; the mock makes a real key impossible to use)
   Command: `next dev -p <port>` (parity with today's behavior; hot, simplest).
6. **Wait for ready**: poll `http://127.0.0.1:<port>/login` until it responds (bounded timeout).
7. **Run Playwright** as a child with `E2E_BASE_URL=http://127.0.0.1:<port>` and the passed-through
   args. `playwright.config.ts` already skips its own `webServer` when `E2E_BASE_URL` is set — no
   config change required.
8. **Teardown (`finally`)**: kill the app's process group (`process.kill(-pid, 'SIGTERM')`, then
   `SIGKILL` after a grace period), stop the Postgres container, `rm -rf` the temp `DATA_ROOT`.
   Also register `SIGINT`/`SIGTERM` handlers so Ctrl-C cleans up. Exit with Playwright's exit code.

### Port handling

No fixed ports anywhere; nothing to avoid.

- **DB port** — Docker assigns it (`listen(0)` equivalent); read back via Testcontainers.
- **App port** — the orchestrator asks the kernel for a free port and hands it to Next:

  ```ts
  import net from 'node:net';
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
  ```

Collision analysis:
- vs play stack on 3000 — never requested; we get a high ephemeral port.
- vs another worktree's run — each probes independently → different ports.
- vs a stale leftover — none exist (app killed, container reaped).

**TOCTOU guard**: a microsecond window exists between closing the probe and Next binding. Mitigated
by binding to `127.0.0.1` (loopback only) and **retrying on `EADDRINUSE`** (re-probe + relaunch,
2–3 attempts). In practice it never fires.

### Process cleanup

`next dev` forks worker processes; killing only the parent PID can orphan a worker that keeps the
port. The orchestrator spawns Next **detached** (its own process group) and kills the whole group,
so no worker survives to hold the port. The Ryuk reaper covers the DB container independently. Net
result: a run — including a crashed or Ctrl-C'd run — leaves nothing behind.

## File changes

- **New** `scripts/e2e.ts` — the orchestrator described above.
- **Edit** `package.json` scripts:
  - `test:e2e` → `tsx scripts/e2e.ts`
  - `test:e2e:headed` → `tsx scripts/e2e.ts --headed`
  - `test:e2e:ui` → `tsx scripts/e2e.ts --ui`
- **Edit** `package.json` devDependencies: add `testcontainers` and `@testcontainers/postgresql`.
- **Untouched**: `playwright.config.ts` (the `E2E_BASE_URL` branch already fits), `compose.dev.yml`,
  the play stack, vitest, `compose.prod.yml`.
- **Docs**: update `CLAUDE.md` "Testing without real auth or real Gemini" / e2e notes to describe
  the new flow and retire the "flip `LLM_MOCK` + recreate the container" dance.

## Dependencies and CLAUDE.md rule #8

Rule #8 says don't add layers we don't need. The new deps (`testcontainers`,
`@testcontainers/postgresql`) are **dev-only** and **remove** bespoke complexity (no hand-rolled
compose port substitution, project-name derivation, free-port shell scanning, or manual teardown)
rather than adding a runtime abstraction. Docker is already required for dev. This will be noted in
the PR description per the rule.

## Testing / verification

- The existing Playwright suite (`e2e/walkthrough.spec.ts`, `feedback.spec.ts`, `photos.spec.ts`)
  must pass unchanged through the new orchestrator — it's the acceptance test for this work.
- Verify isolation by hand: with the play stack running on 3000, run `pnpm test:e2e`; confirm it
  uses ephemeral ports, the play DB is untouched, and `docker ps` shows nothing left afterward.
- Verify parallel safety: run `pnpm test:e2e` in two worktrees at once; both pass, no port clash.
- Verify crash cleanup: SIGINT mid-run; confirm no leftover container/process/temp dir.

## Risks and tradeoffs

- **App runs on host, not in Docker** — a small divergence from the Docker-everything model.
  Accepted: host vitest is the precedent, the DB is still real containerized Postgres, and
  `DATA_ROOT`/photos work via env. Requires host Node/pnpm (already present). Keeping the app in a
  Testcontainers container would reintroduce the bind-mount / `node_modules`-shadow problem that
  compose solves — host-run avoids it.
- **`next dev` cold-compile** can still flake the first session-review timing-budget assertion on a
  fresh `.next` (true today too; not worse). If it becomes annoying, switch the orchestrator to
  `next build && next start` for production-like, faster-at-runtime serving. Out of scope for v1.
- **Docker must be running** — same as today.

## Rejected alternatives

- **Compose test stack** (a `compose.test.yml` with derived ports + per-checkout project name +
  fresh-DB-on-up). Keeps the app in Docker but requires bespoke port/cleanup machinery and leaves
  the stack up between runs — exactly the leftovers and port gymnastics we want gone.
- **App inside a Testcontainers container** — drags back the bind-mount / `node_modules`-shadow
  problem; Testcontainers is built for throwaway *dependencies*, not the hot-reloaded app under test.
- **Scripting the existing single-stack toggle** — automates today's manual dance but gives no
  branch isolation and no DB separation.

## Out of scope / future

- `next build && next start` mode for the orchestrator (flake reduction).
- Wiring this into a future CI pipeline.
- Reusing the orchestrator's ephemeral-Postgres pattern for any future DB-touching integration
  tests beyond Playwright.
