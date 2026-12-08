# Alpha Hardening — Cost Safety Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the app's LLM/disk/quota spend safe for multiple users — an app-wide ceiling + kill switch, a mid-turn budget re-check, closing the two ungated spend paths, request rate limiting, a per-user photo-byte quota, a YouTube-quota guard, and sensitivity-aware provider routing.

**Architecture:** Mostly small, server-only additions that compose with the existing per-user budget gate (`src/server/llm/budget.ts` → `runAgent`). A new `assertLlmAllowed()` becomes the single spend gate, reused at every spend site. A new in-process `rateLimit()` util guards the hot endpoints. Provider selection gains a `lane` so health data never leaves the US/EU zero-retention envelope.

**Tech Stack:** Next.js 16 route handlers, Drizzle (Postgres), Vitest (host-side, mocked at the module boundary — no real DB/LLM, per CLAUDE.md), `@google/genai` + OpenRouter provider registry.

**Source spec:** `docs/superpowers/specs/2026-06-22-alpha-hardening-design.md` §B1. **Conventions:** new env vars → `.env.example` (`git add -f`) + `docs/deploy.md`; every test mocks `@/server/db/*` and `@/server/llm/*`; commit after each task.

---

## File map

- **Create:** `src/server/ratelimit.ts`, `src/server/llm/killswitch.ts`, plus test files under `tests/server/…`.
- **Modify:** `src/server/llm/budget.ts`, `src/server/db/queries.ts`, `src/server/agent/loop.ts`, `src/app/api/chat/route.ts`, `src/server/jobs/runner.ts`, `src/app/api/photos/route.ts`, `src/server/photos/store.ts`, `src/server/exercises/trigger.ts`, `src/server/exercises/research.ts`, `src/server/llm/registry.ts`, `src/server/llm/providers/openrouter.ts`, `src/server/db/schema.ts` (none — no schema change in this plan), `messages/pl.json`, `.env.example`.

---

## Task 1: Global ceiling + kill switch + unified `assertLlmAllowed`

**Files:**
- Modify: `src/server/db/queries.ts` (add `getTotalLlmSpendSince`)
- Create: `src/server/llm/killswitch.ts`
- Modify: `src/server/llm/budget.ts` (add global cap + `assertLlmAllowed`)
- Test: `tests/server/llm/budget.test.ts`

- [ ] **Step 1: Add the global-spend query.** In `src/server/db/queries.ts`, directly after `getUserLlmSpendSince` (line ~30), add the app-wide variant (same shape, no `userId` filter):

```ts
// App-wide LLM spend since `since` — the aggregate ceiling's input (all users).
export async function getTotalLlmSpendSince(since: Date): Promise<number> {
  const rows = await db
    .select({ total: sql<string>`coalesce(sum(${llmCalls.costUsd}), 0)` })
    .from(llmCalls)
    .where(gt(llmCalls.ts, since));
  return Number(rows[0]?.total ?? 0);
}
```

- [ ] **Step 2: Write the kill-switch module (fail-closed on unreadable).** Create `src/server/llm/killswitch.ts`:

```ts
import { statSync } from 'node:fs';

// Emergency hard stop: if LLM_KILL_SWITCH_FILE exists, all LLM work is refused — hot,
// no redeploy. mtime-cached like the allowlist so the stat isn't run per call.
// Fail direction: missing file = allowed; UNREADABLE (permission/IO error) = KILLED.
let cached: { exists: boolean; checkedMs: number } | null = null;
const TTL_MS = 5_000;

export function isLlmKilled(nowMs = Date.now()): boolean {
  const path = process.env.LLM_KILL_SWITCH_FILE?.trim();
  if (!path) return false; // feature disabled
  if (cached && nowMs - cached.checkedMs < TTL_MS) return cached.exists;
  let exists: boolean;
  try {
    statSync(path);
    exists = true;
  } catch (e) {
    // ENOENT = file genuinely absent → allowed. Anything else (EACCES, EIO) → fail closed.
    exists = (e as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
  cached = { exists, checkedMs: nowMs };
  return exists;
}

// Test-only: drop the mtime cache between cases.
export function __resetKillSwitchCache(): void {
  cached = null;
}
```

- [ ] **Step 3: Write the failing test for the global cap + gate.** In `tests/server/llm/budget.test.ts` add (mock the queries + killswitch modules):

```ts
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/server/db/queries', () => ({
  getUserLlmSpendSince: vi.fn(),
  getTotalLlmSpendSince: vi.fn(),
}));
vi.mock('@/server/llm/killswitch', () => ({ isLlmKilled: vi.fn() }));

import { getUserLlmSpendSince, getTotalLlmSpendSince } from '@/server/db/queries';
import { isLlmKilled } from '@/server/llm/killswitch';
import { assertLlmAllowed } from '@/server/llm/budget';

afterEach(() => vi.clearAllMocks());

describe('assertLlmAllowed', () => {
  it('returns null when under all limits', async () => {
    vi.mocked(isLlmKilled).mockReturnValue(false);
    vi.mocked(getTotalLlmSpendSince).mockResolvedValue(1);
    vi.mocked(getUserLlmSpendSince).mockResolvedValue(0.5);
    process.env.GLOBAL_DAILY_BUDGET_USD = '30';
    process.env.TRAINER_DAILY_BUDGET_USD = '3';
    expect(await assertLlmAllowed('u1')).toBeNull();
  });

  it('precedence: kill > global > user', async () => {
    vi.mocked(isLlmKilled).mockReturnValue(true);
    vi.mocked(getTotalLlmSpendSince).mockResolvedValue(999);
    vi.mocked(getUserLlmSpendSince).mockResolvedValue(999);
    expect(await assertLlmAllowed('u1')).toBe('kill');
  });

  it('blocks on global ceiling before checking the user', async () => {
    vi.mocked(isLlmKilled).mockReturnValue(false);
    process.env.GLOBAL_DAILY_BUDGET_USD = '30';
    vi.mocked(getTotalLlmSpendSince).mockResolvedValue(30);
    expect(await assertLlmAllowed('u1')).toBe('global');
    expect(getUserLlmSpendSince).not.toHaveBeenCalled();
  });

  it('global cap disabled when GLOBAL_DAILY_BUDGET_USD=0', async () => {
    vi.mocked(isLlmKilled).mockReturnValue(false);
    process.env.GLOBAL_DAILY_BUDGET_USD = '0';
    process.env.TRAINER_DAILY_BUDGET_USD = '3';
    vi.mocked(getUserLlmSpendSince).mockResolvedValue(0);
    expect(await assertLlmAllowed('u1')).toBeNull();
    expect(getTotalLlmSpendSince).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 4: Run it — expect failure** (`assertLlmAllowed`, `globalDailyBudgetUsd` not defined yet).

Run: `pnpm test tests/server/llm/budget.test.ts`
Expected: FAIL ("assertLlmAllowed is not a function" / import error).

- [ ] **Step 5: Implement the global cap + gate.** In `src/server/llm/budget.ts`, add the `getTotalLlmSpendSince` import, then append:

```ts
import { getTotalLlmSpendSince } from '@/server/db/queries';
import { isLlmKilled } from '@/server/llm/killswitch';

// App-wide rolling-24h ceiling. 0/unset = disabled (kill switch is the hard stop).
export function globalDailyBudgetUsd(): number {
  const raw = process.env.GLOBAL_DAILY_BUDGET_USD?.trim();
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export async function isGlobalOverBudget(now: Date = new Date()): Promise<boolean> {
  const budget = globalDailyBudgetUsd();
  if (budget <= 0) return false;
  const spent = await getTotalLlmSpendSince(new Date(now.getTime() - WINDOW_MS));
  return spent >= budget;
}

export type LlmBlockReason = 'kill' | 'global' | 'user';

// The single spend gate. Reused at every spend site (loop entry + mid-turn, chat route
// photo-describe, research job). Returns the FIRST blocking reason, or null if allowed.
export async function assertLlmAllowed(
  userId: string,
  now: Date = new Date(),
): Promise<LlmBlockReason | null> {
  if (isLlmKilled(now.getTime())) return 'kill';
  if (await isGlobalOverBudget(now)) return 'global';
  if (await isTrainerOverBudget(userId, now)) return 'user';
  return null;
}
```

- [ ] **Step 6: Run tests — expect pass.** Run: `pnpm test tests/server/llm/budget.test.ts` → PASS. Then `pnpm exec tsc --noEmit` → clean.

- [ ] **Step 7: Document the env vars.** In `.env.example` (use `git add -f`) add under an LLM/cost section:

```
# App-wide rolling-24h LLM spend ceiling in USD (0/unset = disabled). Halts all trainer turns.
GLOBAL_DAILY_BUDGET_USD=0
# Emergency hard stop: create this file to refuse ALL LLM work without a redeploy (mtime-cached).
LLM_KILL_SWITCH_FILE=
```

Add a one-line note to `docs/deploy.md` (prod values: `GLOBAL_DAILY_BUDGET_USD=30`, `LLM_KILL_SWITCH_FILE=/data/kill-switch`; the `/data` dir is already mounted).

- [ ] **Step 8: Commit.**

```bash
git add src/server/llm/budget.ts src/server/llm/killswitch.ts src/server/db/queries.ts tests/server/llm/budget.test.ts .env.example docs/deploy.md
git commit -m "llm: add app-wide spend ceiling + hot kill switch + assertLlmAllowed gate"
```

---

## Task 2: Mid-turn budget re-check in the agent loop

**Files:**
- Modify: `src/server/agent/loop.ts` (re-check after each iteration's `recordLlmCall`)
- Test: `tests/server/agent/loop.test.ts`

**Why DB-sum, not in-memory:** the `research` tool records its Pro-call cost out-of-band via its own `recordLlmCall`, so only re-reading the DB sum (via `assertLlmAllowed`) catches it.

- [ ] **Step 1: Write the failing test.** In `tests/server/agent/loop.test.ts`, add a case that lets the entry gate pass but flips over-budget after the first iteration. Follow the file's existing mock setup; the key assertion:

```ts
// budget mock flips: allowed at entry, blocked on the 2nd check.
const over = vi.mocked(assertLlmAllowed);
over.mockResolvedValueOnce(null)   // runAgent entry gate
   .mockResolvedValueOnce('user'); // mid-turn, after iteration 1
// ...drive a 2-iteration turn (tool call then another round)...
const events = await collect(runAgent(input));
const final = events.at(-1);
expect(final).toMatchObject({ type: 'final', text: TRAINER_BUDGET_MESSAGE });
```

(If `loop.test.ts` currently mocks `isTrainerOverBudget` directly, switch the entry gate in `loop.ts` to `assertLlmAllowed` in Step 3 and mock that instead.)

- [ ] **Step 2: Run it — expect failure** (the loop keeps spending past the flip).

Run: `pnpm test tests/server/agent/loop.test.ts`
Expected: FAIL (final is not the budget message).

- [ ] **Step 3: Implement.** In `src/server/agent/loop.ts`:
  1. Replace the entry gate (currently `if (await isTrainerOverBudget(input.userId)) {…}` at line ~154) with `assertLlmAllowed`:

```ts
import { assertLlmAllowed } from '@/server/llm/budget';
// ...
if (await assertLlmAllowed(input.userId, input.now)) {
  log.warn({ userId: input.userId }, 'LLM spend gate blocked turn at entry');
  yield { type: 'final', text: TRAINER_BUDGET_MESSAGE, goalId: activeGoalId ?? null };
  return;
}
```

  2. Add the mid-turn re-check immediately after the `recordLlmCall` block (line ~209, still inside `while (iter…)`):

```ts
if (await assertLlmAllowed(input.userId, input.now)) {
  log.warn({ userId: input.userId, iter }, 'LLM spend gate blocked mid-turn');
  yield { type: 'final', text: TRAINER_BUDGET_MESSAGE, goalId: activeGoalId ?? null };
  return;
}
```

- [ ] **Step 4: Run tests — expect pass.** `pnpm test tests/server/agent/loop.test.ts` → PASS; `pnpm exec tsc --noEmit` → clean. (`isTrainerOverBudget` may now be unused in `loop.ts` — drop the import if so.)

- [ ] **Step 5: Commit.**

```bash
git add src/server/agent/loop.ts tests/server/agent/loop.test.ts
git commit -m "agent: re-check spend gate mid-turn (DB sum) to close the research-tool overshoot"
```

---

## Task 3: Close the two ungated spend paths

**Files:**
- Modify: `src/app/api/chat/route.ts` (gate the photo-describe `Promise.all`)
- Modify: `src/server/jobs/runner.ts` (gate the `exercise_research` job)
- Test: `tests/server/jobs/runner.test.ts` (job path); the chat-route gate is covered by an assertion in the existing route test if present, else add a focused test.

- [ ] **Step 1: Write the failing job test.** In `tests/server/jobs/runner.test.ts` (mock `@/server/llm/budget` + `@/server/exercises/research`):

```ts
it('skips exercise_research when the spend gate blocks', async () => {
  vi.mocked(claimNextJob).mockResolvedValue({
    id: 'j1', type: 'exercise_research', userId: 'u1', payload: { slug: 'pushup' },
  } as any);
  vi.mocked(assertLlmAllowed).mockResolvedValue('global');
  await processOneJob();
  expect(researchExercise).not.toHaveBeenCalled();
  expect(markJobDone).toHaveBeenCalledWith('j1'); // benign: reconciler re-enqueues later
});
```

- [ ] **Step 2: Run it — expect failure.** `pnpm test tests/server/jobs/runner.test.ts` → FAIL (`researchExercise` was called).

- [ ] **Step 3: Implement the job gate.** In `src/server/jobs/runner.ts`, inside the `exercise_research` branch, before `const result = await researchExercise(...)` (line ~60):

```ts
if (await assertLlmAllowed(job.userId)) {
  log.warn({ jobId: job.id, userId: job.userId }, 'spend gate blocked exercise_research; skipping');
  await markJobDone(job.id); // idempotent: slug stays pending; reconciler re-enqueues
  return true;
}
```

Add `import { assertLlmAllowed } from '@/server/llm/budget';`.

- [ ] **Step 4: Implement the chat-route photo-describe gate.** In `src/app/api/chat/route.ts`, wrap the `describeNewPhoto` `Promise.all` block (lines ~201-223) so it is skipped when over budget:

```ts
if (photoMeta.length > 0 && !(await assertLlmAllowed(userId))) {
  // ...existing recentContext + Promise.all(describeNewPhoto…) ...
}
```

(The trainer turn below is already gated by `runAgent`'s entry check, which will surface `TRAINER_BUDGET_MESSAGE`.) Add the `assertLlmAllowed` import.

- [ ] **Step 5: Run tests — expect pass.** `pnpm test tests/server/jobs/runner.test.ts` → PASS; `pnpm exec tsc --noEmit` → clean.

- [ ] **Step 6: Commit.**

```bash
git add src/app/api/chat/route.ts src/server/jobs/runner.ts tests/server/jobs/runner.test.ts
git commit -m "cost: gate photo-describe and the exercise_research job behind the spend gate"
```

---

## Task 4: In-process rate limiter

**Files:**
- Create: `src/server/ratelimit.ts`
- Modify: `src/app/api/chat/route.ts`, `src/app/api/photos/route.ts`, `src/app/api/sessions/route.ts`, `src/ui/landing/actions.ts`
- Modify: `messages/pl.json` (form over-limit message)
- Test: `tests/server/ratelimit.test.ts`

- [ ] **Step 1: Write the failing test.** `tests/server/ratelimit.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { rateLimit, __resetRateLimit } from '@/server/ratelimit';

describe('rateLimit (sliding window)', () => {
  it('allows up to `limit` then blocks, and recovers after the window', () => {
    __resetRateLimit();
    let t = 1_000;
    const opts = { limit: 2, windowMs: 1_000, now: () => t };
    expect(rateLimit('k', opts)).toBe(true);
    expect(rateLimit('k', opts)).toBe(true);
    expect(rateLimit('k', opts)).toBe(false); // 3rd in-window
    t = 2_001;
    expect(rateLimit('k', opts)).toBe(true);  // window rolled off
  });
  it('keys are independent', () => {
    __resetRateLimit();
    const opts = { limit: 1, windowMs: 1_000, now: () => 1_000 };
    expect(rateLimit('a', opts)).toBe(true);
    expect(rateLimit('b', opts)).toBe(true);
    expect(rateLimit('a', opts)).toBe(false);
  });
});
```

- [ ] **Step 2: Run it — expect failure.** `pnpm test tests/server/ratelimit.test.ts` → FAIL (module missing).

- [ ] **Step 3: Implement.** `src/server/ratelimit.ts`:

```ts
// In-process sliding-window limiter. One Node process (single VM) → adequate as an abuse
// backstop. NOT billing-grade: per-process, resets on redeploy. No Redis (see CLAUDE.md).
const hits = new Map<string, number[]>();

export function rateLimit(
  key: string,
  opts: { limit: number; windowMs: number; now?: () => number },
): boolean {
  const now = (opts.now ?? Date.now)();
  const cutoff = now - opts.windowMs;
  const arr = (hits.get(key) ?? []).filter((t) => t > cutoff);
  if (arr.length >= opts.limit) {
    hits.set(key, arr);
    return false;
  }
  arr.push(now);
  hits.set(key, arr);
  return true;
}

// Client IP behind the Cloudflare tunnel.
export function clientIp(headers: Headers): string {
  return headers.get('cf-connecting-ip') || headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
}

export function __resetRateLimit(): void {
  hits.clear();
}
```

- [ ] **Step 4: Run test — expect pass.** `pnpm test tests/server/ratelimit.test.ts` → PASS.

- [ ] **Step 5: Wire the endpoints.** Insert near the top of each handler, after auth resolves the user (or, for the form, using `clientIp`):
  - `src/app/api/chat/route.ts` (after `const userId = …`): `if (!rateLimit(`chat:${userId}`, { limit: 20, windowMs: 60_000 })) return new Response('Too Many Requests', { status: 429 });`
  - `src/app/api/photos/route.ts` (after `const userId = …`): `if (!rateLimit(`photos:${userId}`, { limit: 20, windowMs: 60_000 })) return jsonError(429, 'Too Many Requests', { code: 'rate_limited' });`
  - `src/app/api/sessions/route.ts` (after auth): `if (!rateLimit(`sessions:${userId}`, { limit: 60, windowMs: 60_000 })) return new Response('Too Many Requests', { status: 429 });`
  - `src/ui/landing/actions.ts` (in the request-form server action, before insert): `if (!rateLimit(`accessreq:${clientIp(await headers())}`, { limit: 3, windowMs: 3_600_000 })) return { ok: false, error: t('rateLimited') };` (use `next/headers`; match the action's existing return shape + i18n).

- [ ] **Step 6: Add the form message.** In `messages/pl.json`, under the landing/access-request namespace: `"rateLimited": "Zbyt wiele prób. Spróbuj ponownie za chwilę."`

- [ ] **Step 7: Verify.** `pnpm exec tsc --noEmit` → clean; `pnpm test` → green. Add one route test (e.g. the 21st `photos` POST in-window → 429) if the route test harness exists.

- [ ] **Step 8: Commit.**

```bash
git add src/server/ratelimit.ts src/app/api/chat/route.ts src/app/api/photos/route.ts src/app/api/sessions/route.ts src/ui/landing/actions.ts messages/pl.json tests/server/ratelimit.test.ts
git commit -m "ratelimit: add in-process limiter on chat, photos, sessions, and the access-request form"
```

---

## Task 5: Per-user photo-byte quota

**Files:**
- Modify: `src/server/photos/store.ts` (add `getUserPhotoBytes`)
- Modify: `src/app/api/photos/route.ts` (quota check before insert)
- Modify: `messages/pl.json` + `.env.example`
- Test: `tests/server/photos/store.test.ts` (or a route test)

**Decision (spec §E.4):** byte cap only, **no count cap**; reaping `sent` photos deferred.

- [ ] **Step 1: Write the failing store test.** In `tests/server/photos/store.test.ts` (mock `@/server/db/client`), assert `getUserPhotoBytes` sums `bytes` for the user. Minimal:

```ts
it('getUserPhotoBytes sums the user\'s photo bytes', async () => {
  // arrange the db mock to return [{ total: '1048576' }]
  await expect(getUserPhotoBytes('u1')).resolves.toBe(1_048_576);
});
```

- [ ] **Step 2: Run — expect failure.** `pnpm test tests/server/photos/store.test.ts` → FAIL.

- [ ] **Step 3: Implement the sum.** In `src/server/photos/store.ts` (import `sql` from `drizzle-orm`):

```ts
import { and, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';

// Total bytes the user is currently storing (draft + sent). Backs the per-user quota.
export async function getUserPhotoBytes(userId: string): Promise<number> {
  const rows = await db
    .select({ total: sql<string>`coalesce(sum(${photos.bytes}), 0)` })
    .from(photos)
    .where(eq(photos.userId, userId));
  return Number(rows[0]?.total ?? 0);
}
```

- [ ] **Step 4: Add the quota constant + env.** In `src/server/photos/validate.ts` (next to `MAX_PHOTO_BYTES`):

```ts
// Per-user total photo storage cap (bytes). 0/unset = disabled. Decision: 1 GiB, no count cap.
export function maxPhotoBytesPerUser(): number {
  const raw = process.env.PHOTO_MAX_BYTES_PER_USER?.trim();
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
```

`.env.example` (`git add -f`): `PHOTO_MAX_BYTES_PER_USER=` (prod: `1073741824`).

- [ ] **Step 5: Enforce at upload.** In `src/app/api/photos/route.ts`, after the per-file size check + mime sniff (line ~43), before `insertDraftPhoto` (line ~46):

```ts
const cap = maxPhotoBytesPerUser();
if (cap > 0 && (await getUserPhotoBytes(userId)) + data.byteLength > cap) {
  return jsonError(413, 'storage quota exceeded', { code: 'quota_exceeded' });
}
```

Import `getUserPhotoBytes` + `maxPhotoBytesPerUser`. Add a Polish toast key if the uploader surfaces `code: 'quota_exceeded'` (check the client uploader; add `messages/pl.json` string if so).

- [ ] **Step 6: Verify.** `pnpm test tests/server/photos/store.test.ts` → PASS; `pnpm exec tsc --noEmit` → clean.

- [ ] **Step 7: Commit.**

```bash
git add src/server/photos/store.ts src/app/api/photos/route.ts src/server/photos/validate.ts messages/pl.json .env.example tests/server/photos/store.test.ts
git commit -m "photos: enforce a per-user byte quota (1 GiB, no count cap) at upload"
```

---

## Task 6: YouTube-quota guard

**Files:**
- Modify: `src/server/db/queries.ts` (distinct-slug-per-user-24h count)
- Modify: `src/server/exercises/trigger.ts` (per-user distinct cap at enqueue, both paths)
- Modify: `src/server/exercises/research.ts` / `src/server/video/youtube-search.ts` (app-level search-unit budget + backoff)
- Modify: `.env.example`
- Test: `tests/server/exercises/trigger.test.ts`

- [ ] **Step 1: Add the count query.** In `src/server/db/queries.ts`, a count of DISTINCT exercise-research slugs a user enqueued in the last 24h (reads `agentJobs`):

```ts
export async function countDistinctResearchSlugsSince(userId: string, since: Date): Promise<number> {
  const rows = await db
    .select({ n: sql<string>`count(distinct ${agentJobs.payload}->>'slug')` })
    .from(agentJobs)
    .where(and(eq(agentJobs.userId, userId), eq(agentJobs.type, 'exercise_research'), gt(agentJobs.createdAt, since)));
  return Number(rows[0]?.n ?? 0);
}
```

(Verify `agentJobs` has `type`, `payload`, `createdAt` columns; adjust column names to `schema.ts` if they differ.)

- [ ] **Step 2: Write the failing trigger test.** In `tests/server/exercises/trigger.test.ts` (mock `@/server/db/queries`, `@/server/exercises/store`, `@/server/jobs/enqueue`): when the user is already at `RESEARCH_MAX_DISTINCT_PER_USER_DAY`, `enqueueExerciseResearch` is **not** called for a new slug.

- [ ] **Step 3: Run — expect failure.** `pnpm test tests/server/exercises/trigger.test.ts` → FAIL.

- [ ] **Step 4: Implement the per-user cap.** In `src/server/exercises/trigger.ts`, factor the enqueue into a guarded helper used by BOTH `triggerExerciseResearch` and `triggerOnDemandResearch`:

```ts
const RESEARCH_MAX = Number(process.env.RESEARCH_MAX_DISTINCT_PER_USER_DAY ?? '5');

async function enqueueGuarded(userId: string, slugs: string[]): Promise<void> {
  if (slugs.length === 0) return;
  if (RESEARCH_MAX > 0) {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const used = await countDistinctResearchSlugsSince(userId, since);
    if (used >= RESEARCH_MAX) {
      log.info({ userId, used }, 'per-user research cap reached; deferring enqueue');
      return; // slug stays pending; reconciler/global reuse heals it
    }
  }
  await Promise.all(slugs.map((slug) => enqueueExerciseResearch({ userId, slug })));
}
```

Replace the two `await Promise.all(inserted.map(... enqueueExerciseResearch ...))` calls with `await enqueueGuarded(userId, inserted)`. Import `countDistinctResearchSlugsSince`.

- [ ] **Step 5: App-level search-unit budget.** In the YouTube search path (`src/server/video/youtube-search.ts` / `src/server/exercises/research.ts:~263`), add a process-wide daily unit counter (each `search.list` ≈ 100 units; reset at the PT midnight boundary). Before issuing a `search.list`, if the day's estimated units ≥ `YOUTUBE_DAILY_UNIT_BUDGET` (default 8000, leaving headroom under the 10k quota), skip search → research degrades to "no video" (already a safe path when the key is unset). Keep it a simple module-level `{ day: string; units: number }` guard.

- [ ] **Step 6: Env + verify.** `.env.example` (`git add -f`): `RESEARCH_MAX_DISTINCT_PER_USER_DAY=5`, `YOUTUBE_DAILY_UNIT_BUDGET=8000`. Run `pnpm test tests/server/exercises/trigger.test.ts` → PASS; `pnpm exec tsc --noEmit` → clean.

- [ ] **Step 7: Commit.**

```bash
git add src/server/db/queries.ts src/server/exercises/trigger.ts src/server/exercises/research.ts src/server/video/youtube-search.ts .env.example tests/server/exercises/trigger.test.ts
git commit -m "research: cap distinct exercises/user/day + an app-level YouTube unit budget"
```

---

## Task 7: Sensitivity-aware provider routing + pinned OpenRouter

**Files:**
- Modify: `src/server/llm/registry.ts` (`getProvider(lane)`)
- Modify: `src/server/llm/providers/openrouter.ts` (pin the `provider` policy in the request body)
- Modify: `src/server/exercises/research.ts` (request the `nonpersonal` lane)
- Modify: `.env.example`
- Test: `tests/server/llm/registry.test.ts`, `tests/server/llm/providers/openrouter.test.ts` (or extend existing)

- [ ] **Step 1: Write the failing routing test.** `tests/server/llm/registry.test.ts`:

```ts
it('nonpersonal lane uses LLM_PROVIDER_NONPERSONAL when set; sensitive ignores it', () => {
  process.env.LLM_PROVIDER = 'openrouter';
  process.env.OPENROUTER_API_KEY = 'k'; process.env.OPENROUTER_MODEL = 'deepseek/deepseek-v4-pro';
  process.env.LLM_PROVIDER_NONPERSONAL = 'openrouter';
  process.env.OPENROUTER_MODEL_NONPERSONAL = 'deepseek/deepseek-v4-flash';
  expect(getProvider('nonpersonal').modelId).toBe('deepseek/deepseek-v4-flash');
  expect(getProvider('sensitive').modelId).toBe('deepseek/deepseek-v4-pro');
  expect(getProvider().modelId).toBe('deepseek/deepseek-v4-pro'); // default = sensitive
});
```

- [ ] **Step 2: Run — expect failure.** `pnpm test tests/server/llm/registry.test.ts` → FAIL (`getProvider` takes no arg).

- [ ] **Step 3: Implement the lane.** In `src/server/llm/registry.ts`, give `getProvider` an optional `lane: 'sensitive' | 'nonpersonal' = 'sensitive'`. For `nonpersonal`, if `LLM_PROVIDER_NONPERSONAL` is set, resolve that provider with its own `OPENROUTER_MODEL_NONPERSONAL` (fall back to the sensitive provider otherwise). Default + `sensitive` behave exactly as today. Keep the mock short-circuit first.

- [ ] **Step 4: Pin the OpenRouter provider policy.** In `src/server/llm/providers/openrouter.ts`, extend `openrouterProvider`'s opts with an optional `providerRouting?: object` and include it in the request `body` (line ~105):

```ts
const body = {
  model: modelId, messages, ...(tools ? { tools } : {}),
  stream: true, stream_options: { include_usage: true },
  reasoning: { effort: req.thinking, exclude: true },
  ...(opts.providerRouting ? { provider: opts.providerRouting } : {}),
};
```

In `registry.ts`, the `sensitive` OpenRouter provider passes the pinned policy from env (parsed once): `OPENROUTER_PROVIDER_ROUTING` (a JSON string), defaulting to:

```json
{"only":["fireworks","deepinfra","together"],"data_collection":"deny","zdr":true,"allow_fallbacks":false}
```

The `nonpersonal` provider passes **no** routing (cheap path may use any/China host).

- [ ] **Step 5: Tag the research call.** In `src/server/exercises/research.ts`, wherever it obtains a provider/model for the research LLM call, request the `nonpersonal` lane. (If research uses `generateAgentStream`/`gemini.ts` rather than the registry, thread a `lane` param there instead; the trainer loop + photo-describe stay on `sensitive`/default.)

- [ ] **Step 6: Env + verify.** `.env.example` (`git add -f`):

```
# Cheap lane for the NON-PERSONAL exercise-research call only (China-DeepSeek OK). Unset → sensitive lane.
LLM_PROVIDER_NONPERSONAL=
OPENROUTER_MODEL_NONPERSONAL=
# Pinned OpenRouter routing for the SENSITIVE lane (health data). JSON; see the alpha spec B1.7.
OPENROUTER_PROVIDER_ROUTING={"only":["fireworks","deepinfra","together"],"data_collection":"deny","zdr":true,"allow_fallbacks":false}
```

Run `pnpm test tests/server/llm/registry.test.ts` and the openrouter test → PASS; `pnpm exec tsc --noEmit` → clean. Document in `docs/deploy.md`: the OpenRouter dashboard ZDR/region setup + the Novita/ZDR trap (alpha spec B1.7).

- [ ] **Step 7: Commit.**

```bash
git add src/server/llm/registry.ts src/server/llm/providers/openrouter.ts src/server/exercises/research.ts .env.example docs/deploy.md tests/server/llm/
git commit -m "llm: sensitivity-aware lane routing + pinned US/EU zero-retention OpenRouter providers"
```

---

## Task 8: Workstream verification

- [ ] **Step 1:** `pnpm test` → all green. **Step 2:** `pnpm exec tsc --noEmit` → clean. **Step 3:** `pnpm lint` → clean. **Step 4:** `pnpm test:e2e` → green (no e2e behavior changed here, but confirm nothing regressed). **Step 5:** Run `/code-review` on the branch diff; `/security-review` (this workstream is security-sensitive). Address findings, re-run tests. **Step 6:** Update the parent spec's §4 minimum-bar checkboxes for the cost-safety items.

---

## Self-review notes

- **Spec coverage:** Task 1 ↔ B1.1; Task 2 ↔ B1.2; Task 3 ↔ B1.3; Task 4 ↔ B1.4; Task 5 ↔ B1.5; Task 6 ↔ B1.6; Task 7 ↔ B1.7. All §B1 items covered.
- **Type consistency:** `assertLlmAllowed(userId, now?) → LlmBlockReason | null` is defined in Task 1 and used unchanged in Tasks 2 & 3. `rateLimit(key, {limit, windowMs, now?}) → boolean` defined and used consistently in Task 4. `getProvider(lane?)` defined in Task 7.
- **Brownfield note for the executor:** integration line numbers are from 2026-06-22 (`d4777a4`); **read the live file** before editing — match the surrounding code, don't paste blindly. Where a current test mocks `isTrainerOverBudget` directly, migrate it to mock `assertLlmAllowed`.
- **Verify-before-coding:** confirm `agentJobs` column names (`type`/`payload`/`createdAt`) in `schema.ts` for Task 6's query, and whether `exercises/research.ts` selects its model via the registry or `gemini.ts` for Task 7's lane tagging.
