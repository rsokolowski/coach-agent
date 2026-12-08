# Multi-Goal Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add sequential multi-goal support — a goal lifecycle (active/paused + a `completed_at` milestone), starting/switching/returning to goals via an explicit selected-goal pointer, a header switcher, and a cross-goal knowledge boundary — without concurrent active goals.

**Architecture:** The `goals` table already enforces one `active` goal per user and already splits goal-scoped from user-scoped state. We add (1) a persisted `selected_goal_id` "what am I viewing" pointer resolved by one `getSelectedGoal` helper that every *view* path uses (lifecycle paths keep `getActiveGoal`); (2) the new-goal draft as a first-class `goals` row (`status='draft'`) so chat never lands on `NULL`; (3) a `complete_goal` tool + completion detection in `close_day`; (4) cross-goal knowledge as a structured `[OTHER_GOALS]` context block + a distilled dossier in `user_profile` (maintained by `close_day`) + an on-demand `read_past_goal` tool. Phase 1 is pure plumbing — with nobody setting the pointer yet, `getSelectedGoal` falls back to `getActiveGoal`, so single-goal behavior is unchanged.

**Tech Stack:** Next.js 16 (App Router, server components + server actions), React 19, Drizzle ORM + Postgres 16, `@google/genai` tool schemas, Vitest 4 (host-side, mocked), Playwright e2e (ephemeral stack via `scripts/e2e.ts`), `next-intl` (`messages/pl.json`).

Spec: `docs/superpowers/specs/2026-06-19-multi-goal-design.md`.

## Global Constraints

- **TypeScript strict + `noUncheckedIndexedAccess`.** Index access yields `T | undefined`; handle it. Run `pnpm exec tsc --noEmit` as part of every task's verification.
- **Localization split:** English for code identifiers, status enums, tool names, DB columns, system-prompt instructions. Polish for all user-visible strings — and those live **only** in `messages/pl.json` (never hardcoded in components). Workbook/KB/dossier/chat content is Polish.
- **AI-authored persistent text is date-prefixed** (`[YYYY-MM-DD ...]`) per the spec's time-and-locale rule; `[OTHER_GOALS]` lines carry timestamps in the `[YYYY-MM-DD HH:MM Wd]` format via `formatLocalTime`.
- **Tools:** typed `ToolDef` (`{ name, description, parameters: Schema, execute(input, ctx) }`), registered in `src/server/agent/tools/index.ts`, advertised in `src/server/agent/prompts/system.en.md`, ≥1 unit test. **Do NOT write `agent_audit` from a tool** — the loop audits every call centrally (`loop.ts:157`).
- **No real LLM or DB in unit tests.** Mock at the module boundary: `vi.mock('@/server/db/client', ...)` and/or `vi.mock('@/server/db/queries', ...)`; the goal-tool tests do not mock gemini. Follow the canonical patterns in `tests/server/agent/tools/goal.test.ts` (db `dbCalls` mock) and `tests/server/agent/loop.test.ts`.
- **Drizzle/pg are Node-only.** Every route/handler touching `@/server/db/*` must be on the Node runtime (`export const runtime = 'nodejs'` where applicable; dev routes already declare it).
- **Migrations:** edit `src/server/db/schema.ts` → `pnpm db:generate` → inspect the generated `drizzle/NNNN_*.sql` → it applies on app boot or via `pnpm db:migrate` (needs `DATABASE_URL`). Partial unique indexes use `uniqueIndex(name).on(col).where(sql\`...\`)`.
- **e2e determinism:** seed state via a dev route (added in Task 1.0), NOT by driving the mock agent — a newly added gemini-mock branch can be served stale by `next dev` (documented gotcha). Reuse `devLogin(page, label)` and `chatSendButton(page)` from `e2e/helpers.ts`.
- **Commits:** imperative mood, scoped prefix (`db:`, `agent:`, `chat:`, `ui:`, `i18n:`, `test:`, `infra:`). End every commit message body with:
  `Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>`
- **Selected-goal storage decision:** a dedicated `user_state(user_id PK, selected_goal_id, updated_at)` table (clean separation; no coupling to whether a `user_profile` row exists yet).

## File Structure

**New files:**
- `src/server/goals/state.ts` — server-side goal lifecycle ops: `setSelectedGoal`, `startNewGoalDraft`, `abandonDraftAndSelect`, `switchToGoal` (wraps select + status flip).
- `src/server/goals/actions.ts` — `'use server'` action wrappers used by the switcher UI.
- `src/server/agent/tools/complete-goal.ts` — `complete_goal` tool.
- `src/server/agent/tools/read-past-goal.ts` — `read_past_goal` tool.
- `src/ui/nav/GoalSwitcher.tsx` — client header dropdown.
- `src/app/api/dev/seed-goal/route.ts` — dev-only deterministic goal/profile/state seeder for e2e.
- Test files mirroring each (under `tests/...`) + e2e specs under `e2e/`.

**Modified files:**
- `src/server/db/schema.ts` — `goals.lastActivityAt`, `goals_one_draft_per_user`, `goals_user_lastactivity_idx`, new `userState` table.
- `src/server/db/queries.ts` — `getSelectedGoal`, `getGoalById`, `listUserGoals`, `listOtherGoals`, `touchGoalActivity`, `setSelectedGoalId`, `readUserState`.
- `src/server/auth-gate.ts` — `requireOnboarded` returns `selectedGoalId`.
- `src/server/agent/context.ts` — resolve via `getSelectedGoal`; skip goal sections for a draft; add `[OTHER_GOALS]`.
- `src/server/agent/tools/goal.ts` — rework `create_goal` to "establish from draft".
- `src/server/agent/tools/index.ts` — register the two new tools.
- `src/app/api/chat/route.ts` — draft bootstrap + scope by selected goal + bump activity.
- `src/app/(app)/{today,plan,charts,workbook}/page.tsx`, `src/app/page.tsx`, `src/app/(app)/chat/page.tsx`, `src/app/(app)/layout.tsx` — scope views by selected goal; render switcher.
- `src/app/api/chat/reconcile/route.ts` + `src/server/jobs/prompts.ts` — goal-resume opener variant.
- `src/server/jobs/handlers/close-day.ts` + `src/server/jobs/prompts.ts` + `src/server/jobs/runner.ts` — completion detection + outcome/dossier distillation.
- `src/server/agent/prompts/system.en.md` — durable-fact discipline, new tools, `[OTHER_GOALS]`.
- `messages/pl.json` — switcher strings.

---

# Phase 1 — Data model + resolution plumbing (behavior-preserving)

Phase outcome: schema + queries + view rewiring land with **no behavioral change** (pointer is always null → `getSelectedGoal` returns the active goal). The existing unit + e2e suites must still pass.

### Task 1.0: Dev seed route for goals/profile/state (e2e prerequisite)

**Files:**
- Create: `src/app/api/dev/seed-goal/route.ts`
- Test: covered by e2e usage (Phase 2+); add a smoke unit test `tests/app/dev-seed-goal.test.ts` is optional — skip (route is dev-gated glue). Verify via tsc + a manual curl note.

**Interfaces:**
- Produces: `POST /api/dev/seed-goal` body `{ name: string, status?: 'active'|'paused'|'draft', completed?: boolean, statement?: string, lastActivityDaysAgo?: number, profileNotes?: string }` → `{ ok: true, goalId: string }`. Creates the goal for the logged-in dev user, seeds `goal_profile` + `goal_workbook`, optionally a `user_profile` row (if `profileNotes`), sets `user_state.selected_goal_id` to this goal when `status==='active'|'draft'`. Dev-gated like the other seed routes.

- [ ] **Step 1: Write the route**

```ts
// src/app/api/dev/seed-goal/route.ts
import { NextRequest, NextResponse } from 'next/server';
import { eq, and } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { goals, goalProfile, goalWorkbook, userProfile } from '@/server/db/schema';
import { setSelectedGoalId } from '@/server/db/queries';
import { auth } from '@/server/auth';

export const runtime = 'nodejs';

// Dev-only deterministic seeder so e2e can build multi-goal state WITHOUT driving the
// mock agent (a freshly added gemini-mock branch can be served stale by `next dev`).
export async function POST(req: NextRequest) {
  if (process.env.AUTH_DEV_LOGIN !== 'true') return new NextResponse('Disabled', { status: 404 });
  const session = await auth();
  if (!session?.user?.id) return new NextResponse('Unauthorized', { status: 401 });
  const userId = session.user.id;

  const body = (await req.json().catch(() => ({}))) as {
    name?: string;
    status?: 'active' | 'paused' | 'draft';
    completed?: boolean;
    statement?: string;
    lastActivityDaysAgo?: number;
    profileNotes?: string;
  };
  const name = body.name ?? 'Cel testowy';
  const status = body.status ?? 'active';
  const daysAgo = body.lastActivityDaysAgo ?? 0;
  const lastActivityAt = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000);

  // Demote any existing active goal first so the one-active partial unique index holds.
  if (status === 'active') {
    await db.update(goals).set({ status: 'paused' }).where(and(eq(goals.userId, userId), eq(goals.status, 'active')));
  }

  const inserted = await db
    .insert(goals)
    .values({
      userId,
      name,
      status,
      lastActivityAt,
      completedAt: body.completed ? new Date() : null,
    })
    .returning({ id: goals.id });
  const goalId = inserted[0]!.id;

  await db.insert(goalProfile).values({ goalId, data: { statement: body.statement ?? name } });
  await db.insert(goalWorkbook).values({ goalId, markdown: '' });

  if (body.profileNotes) {
    await db
      .insert(userProfile)
      .values({ userId, data: { notes: body.profileNotes }, updatedAt: new Date() })
      .onConflictDoUpdate({ target: userProfile.userId, set: { data: { notes: body.profileNotes }, updatedAt: new Date() } });
  }

  if (status === 'active' || status === 'draft') {
    await setSelectedGoalId(userId, goalId);
  }

  return NextResponse.json({ ok: true, goalId });
}
```

(Depends on `setSelectedGoalId` from Task 1.2 and the schema from Task 1.1 — implement those first, then return to verify this compiles. Listed first because every later e2e task consumes it.)

- [ ] **Step 2: Commit** (after 1.1 + 1.2 land and tsc passes)

```bash
git add src/app/api/dev/seed-goal/route.ts
git commit -m "infra: dev-only seed-goal route for deterministic multi-goal e2e"
```

### Task 1.1: Schema deltas + migration

**Files:**
- Modify: `src/server/db/schema.ts` (goals table block ~`:115-133`; add `userState` table)
- Generate: `drizzle/NNNN_*.sql` via `pnpm db:generate`

**Interfaces:**
- Produces: `goals.lastActivityAt: timestamptz NOT NULL` (Drizzle `lastActivityAt`), index `goals_user_lastactivity_idx`, partial unique index `goals_one_draft_per_user`; table `userState` = `{ userId: text PK FK→users cascade, selectedGoalId: uuid FK→goals set null, updatedAt: timestamptz }`.

- [ ] **Step 1: Edit `goals` table** — add the column + indexes. In `src/server/db/schema.ts`, the goals table currently ends with two index entries; add to the values and the index array:

```ts
// inside pgTable('goals', { ... }) value object, after `completedAt`:
    lastActivityAt: timestamp('last_activity_at', { withTimezone: true }).notNull().defaultNow(),
```

```ts
// inside the goals index-array callback, add alongside the existing indexes:
    index('goals_user_lastactivity_idx').on(t.userId, t.lastActivityAt),
    // At most one draft (in-progress new goal) per user, mirroring the one-active index.
    uniqueIndex('goals_one_draft_per_user').on(t.userId).where(sql`${t.status} = 'draft'`),
```

- [ ] **Step 2: Add `userState` table** — after the `userProfile` table block:

```ts
// Per-user UI state. `selectedGoalId` is "the goal the user is currently viewing" — it can
// point at the active goal OR a draft. Distinct from getActiveGoal() (status='active'),
// which the lifecycle paths still use. ON DELETE SET NULL so deleting a draft can't dangle it.
export const userState = pgTable('user_state', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  selectedGoalId: uuid('selected_goal_id').references(() => goals.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
```

- [ ] **Step 3: Generate the migration**

Run: `pnpm db:generate`
Expected: a new `drizzle/00NN_*.sql` containing `ALTER TABLE "goals" ADD COLUMN "last_activity_at" ...`, `CREATE TABLE "user_state" ...`, `CREATE INDEX "goals_user_lastactivity_idx" ...`, and `CREATE UNIQUE INDEX "goals_one_draft_per_user" ON "goals" ... WHERE "goals"."status" = 'draft'`.

- [ ] **Step 4: Add a backfill statement** to the generated SQL (so existing rows order correctly; `DEFAULT now()` would tie them all at migration time). Append after the ADD COLUMN line (and `--> statement-breakpoint`):

```sql
UPDATE "goals" SET "last_activity_at" = GREATEST(
  "started_at",
  COALESCE((SELECT MAX(pi."completed_at") FROM "plan_items" pi WHERE pi."goal_id" = "goals"."id"), "started_at")
);
```

- [ ] **Step 5: Verify types + apply**

Run: `pnpm exec tsc --noEmit` → PASS.
Run (against a scratch DB or the dev stack): `DATABASE_URL=... pnpm db:migrate` → "migrations applied".

- [ ] **Step 6: Commit**

```bash
git add src/server/db/schema.ts drizzle/
git commit -m "db: goals.last_activity_at + one-draft index + user_state table"
```

### Task 1.2: Goal queries (selected/list/touch/state)

**Files:**
- Modify: `src/server/db/queries.ts`
- Test: `tests/server/db/goal-queries.test.ts`

**Interfaces:**
- Produces:
  - `getGoalById(userId: string, goalId: string)` → goal row | null (ownership-filtered).
  - `getSelectedGoal(userId: string)` → goal row | null. Reads `user_state.selectedGoalId`; if set and the goal exists+owned, returns it (may be a draft); else falls back to `getActiveGoal(userId)`.
  - `listUserGoals(userId)` → all non-draft goals, ordered: active first, then by `lastActivityAt` desc.
  - `listOtherGoals(userId, limit: number)` → up to `limit` non-active, non-draft goals by `lastActivityAt` desc (for `[OTHER_GOALS]`).
  - `readUserState(userId)` → user_state row | null.
  - `setSelectedGoalId(userId, goalId: string | null)` → void (upsert).
  - `touchGoalActivity(goalId: string)` → void (sets `lastActivityAt = now()`).

- [ ] **Step 1: Write failing tests** — `tests/server/db/goal-queries.test.ts`. Use a node env and the chainable-db mock shape from `tests/server/agent/tools/goal.test.ts` (module-level `dbCalls`), adapted to capture `select` results. Keep it focused on the fallback logic and ordering shape:

```ts
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  userStateRow: null as null | { selectedGoalId: string | null },
  goalsById: new Map<string, unknown>(),
  activeGoal: null as null | { id: string; status: string },
}));

vi.mock('@/server/db/client', () => {
  // Minimal query-shape stub: each query path returns from `state`. We assert behavior
  // (which branch ran), not SQL. getSelectedGoal/getActiveGoal call .select().from().where().limit().
  const passthrough = () => stub;
  const stub: Record<string, unknown> = {};
  for (const k of ['select', 'from', 'where', 'orderBy']) stub[k] = passthrough;
  return { db: stub };
});

// getSelectedGoal composes getActiveGoal + readUserState + getGoalById; mock those primitives
// and assert the fallback wiring directly.
vi.mock('@/server/db/queries', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return actual; // we import the real module; primitives are exercised via injected state below
});

import * as q from '@/server/db/queries';

beforeEach(() => {
  state.userStateRow = null;
  state.activeGoal = null;
  state.goalsById.clear();
});

describe('getSelectedGoal', () => {
  it('falls back to the active goal when no pointer is set', async () => {
    // With user_state empty, getSelectedGoal must equal getActiveGoal.
    vi.spyOn(q, 'readUserState').mockResolvedValueOnce(null as never);
    vi.spyOn(q, 'getActiveGoal').mockResolvedValueOnce({ id: 'g-active', status: 'active' } as never);
    const sel = await q.getSelectedGoal('u1');
    expect(sel).toMatchObject({ id: 'g-active' });
  });

  it('returns the pointed goal (incl. a draft) when the pointer is set and owned', async () => {
    vi.spyOn(q, 'readUserState').mockResolvedValueOnce({ selectedGoalId: 'g-draft' } as never);
    vi.spyOn(q, 'getGoalById').mockResolvedValueOnce({ id: 'g-draft', status: 'draft' } as never);
    const getActive = vi.spyOn(q, 'getActiveGoal');
    const sel = await q.getSelectedGoal('u1');
    expect(sel).toMatchObject({ id: 'g-draft', status: 'draft' });
    expect(getActive).not.toHaveBeenCalled();
  });

  it('falls back to active when the pointer dangles (goal deleted)', async () => {
    vi.spyOn(q, 'readUserState').mockResolvedValueOnce({ selectedGoalId: 'gone' } as never);
    vi.spyOn(q, 'getGoalById').mockResolvedValueOnce(null as never);
    vi.spyOn(q, 'getActiveGoal').mockResolvedValueOnce({ id: 'g-active', status: 'active' } as never);
    const sel = await q.getSelectedGoal('u1');
    expect(sel).toMatchObject({ id: 'g-active' });
  });
});
```

- [ ] **Step 2: Run → fail**

Run: `pnpm exec vitest run tests/server/db/goal-queries.test.ts`
Expected: FAIL (`getSelectedGoal`/`getGoalById`/`readUserState` not exported).

- [ ] **Step 3: Implement the queries** in `src/server/db/queries.ts`. Add `userState` to the schema import. Then:

```ts
export async function getGoalById(userId: string, goalId: string) {
  const rows = await db
    .select()
    .from(goals)
    .where(and(eq(goals.id, goalId), eq(goals.userId, userId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function readUserState(userId: string) {
  const rows = await db.select().from(userState).where(eq(userState.userId, userId)).limit(1);
  return rows[0] ?? null;
}

export async function setSelectedGoalId(userId: string, goalId: string | null) {
  await db
    .insert(userState)
    .values({ userId, selectedGoalId: goalId, updatedAt: new Date() })
    .onConflictDoUpdate({ target: userState.userId, set: { selectedGoalId: goalId, updatedAt: new Date() } });
}

// "What the user is viewing." The pointer may name a draft or the active goal; if it's
// unset or dangling we fall back to the status-based active goal. Lifecycle paths use
// getActiveGoal directly — this is for VIEW paths only.
export async function getSelectedGoal(userId: string) {
  const st = await readUserState(userId);
  if (st?.selectedGoalId) {
    const g = await getGoalById(userId, st.selectedGoalId);
    if (g) return g;
  }
  return getActiveGoal(userId);
}

// Switcher list: every non-draft goal, active pinned first, then most-recently-active.
export async function listUserGoals(userId: string) {
  return db
    .select()
    .from(goals)
    .where(and(eq(goals.userId, userId), sql`${goals.status} <> 'draft'`))
    .orderBy(sql`(${goals.status} = 'active') desc`, desc(goals.lastActivityAt));
}

// Top-N non-active, non-draft goals for the [OTHER_GOALS] context block.
export async function listOtherGoals(userId: string, limit: number) {
  return db
    .select()
    .from(goals)
    .where(
      and(eq(goals.userId, userId), sql`${goals.status} not in ('active','draft')`),
    )
    .orderBy(desc(goals.lastActivityAt))
    .limit(limit);
}

export async function touchGoalActivity(goalId: string) {
  await db.update(goals).set({ lastActivityAt: new Date() }).where(eq(goals.id, goalId));
}
```

- [ ] **Step 4: Run → pass**

Run: `pnpm exec vitest run tests/server/db/goal-queries.test.ts` → PASS.
Run: `pnpm exec tsc --noEmit` → PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/db/queries.ts tests/server/db/goal-queries.test.ts
git commit -m "db: getSelectedGoal/getGoalById/listUserGoals/listOtherGoals + user_state helpers"
```

### Task 1.3: Rewire view paths to the selected goal (no-op for single-goal users)

**Files:**
- Modify: `src/server/auth-gate.ts`, `src/server/agent/context.ts`, `src/app/api/chat/route.ts`, `src/app/(app)/chat/page.tsx`, `src/app/(app)/{today,plan,charts,workbook}/page.tsx`, `src/app/page.tsx`, `src/app/(app)/layout.tsx`
- Test: `tests/server/agent/context.test.ts` (existing — must still pass), add `tests/server/auth-gate-selected.test.ts`

**Interfaces:**
- Consumes: `getSelectedGoal` (Task 1.2).
- Produces: `requireOnboarded()` now returns `{ userId, activeGoalId, selectedGoalId, email }`. `selectedGoalId` = the selected goal's id (defaults to the active goal's id when no pointer). View paths scope by `selectedGoalId`.

- [ ] **Step 1: `requireOnboarded` returns `selectedGoalId`.** Edit `src/server/auth-gate.ts`:

```ts
import { getActiveGoal, getSelectedGoal, readUserProfile } from '@/server/db/queries';

export async function requireOnboarded(): Promise<{
  userId: string;
  activeGoalId: string;
  selectedGoalId: string;
  email: string | null;
}> {
  const { userId, session } = await requireSession();
  const [profile, active] = await Promise.all([readUserProfile(userId), getActiveGoal(userId)]);
  const profileEmpty = !profile?.data || Object.keys(profile.data as object).length === 0;
  if (profileEmpty || !active) {
    redirect('/chat');
  }
  // active exists here; selected may differ only while a draft is open (selected = draft).
  const selected = await getSelectedGoal(userId);
  return {
    userId,
    activeGoalId: active.id,
    selectedGoalId: selected?.id ?? active.id,
    email: session.user?.email ?? null,
  };
}
```

- [ ] **Step 2: Page loaders scope by `selectedGoalId`.** In each of `today/page.tsx`, `plan/page.tsx`, `charts/page.tsx`, `workbook/page.tsx`, change the destructure and the id used for goal-scoped reads:

```ts
// before:  const { activeGoalId } = await requireOnboarded();
// after:
const { selectedGoalId } = await requireOnboarded();
// ...then replace every `activeGoalId` used to scope a read in that file with `selectedGoalId`.
```

(Each file uses the id exactly where shown in the reference: `today` for the plan_items/getDaySummary/listUnclosedDays reads; `plan` for the plan_items range + `listDaySummaries`; `charts` for `listChartDefs`; `workbook` for `readGoalWorkbook`. A draft has none of these → empty workspace.)

- [ ] **Step 3: `app/page.tsx` and `chat/page.tsx` resolve the selected goal.** Replace their `getActiveGoal(userId)` call with `getSelectedGoal(userId)` for the goal used to scope reads (home today-status; chat history + `markProactiveRead`). Keep `getActiveGoal` only if a lifecycle decision needs it.

- [ ] **Step 4: `layout.tsx` resolves selected for display, active for badge.** Keep `getActiveGoal` for the unread badge count, add `getSelectedGoal` for the switcher label (used in Task 3.1). For now:

```ts
import { getActiveGoal, getSelectedGoal, countUnreadProactive, hasAcceptedCurrentTerms } from '@/server/db/queries';
// ...
const [active, selected] = await Promise.all([
  getActiveGoal(session.user.id),
  getSelectedGoal(session.user.id),
]);
const unread = await countUnreadProactive(session.user.id, active?.id ?? null);
// `selected` is used by the GoalSwitcher in Task 3.1.
```

- [ ] **Step 5: chat route scopes by selected goal.** In `src/app/api/chat/route.ts`, replace the `getActiveGoal(userId)` resolution with `getSelectedGoal(userId)` and rename the local to `selectedGoal`/`selectedGoalId`. The chat read `goalCond`, the user/assistant message `goalId` stamping, and the `runAgent({ activeGoalId })` argument all use `selectedGoalId`. (Ownership check on `exItem.goalId` stays comparing to `selectedGoalId`.) This is what makes the draft conversation read/write against the draft id in Phase 2; with no draft it equals the active goal — unchanged.

- [ ] **Step 6: context builder resolves selected; skips goal sections for a draft.** In `src/server/agent/context.ts` `buildPreamble`, swap the top-level fetch and guard:

```ts
// was: getActiveGoal(input.userId)  — now resolve the *viewed* goal.
const [profile, selectedGoal, kbIndex, photoRows] = await Promise.all([
  readUserProfile(input.userId),
  getSelectedGoal(input.userId),
  buildKbIndex(getDataRoot(), input.userId),
  listRecentPhotos(input.userId, PHOTOS_INDEX_LIMIT),
]);
// A draft has no plan/workbook/charts yet and the agent is mid-onboarding for it; treat it
// like "no active goal" for section rendering (the [OTHER_GOALS]/dossier give the context).
const activeGoal = selectedGoal && selectedGoal.status !== 'draft' ? selectedGoal : null;
```

(Update the import line to include `getSelectedGoal`. The rest of the function — `if (activeGoal) {...}` — is unchanged.)

- [ ] **Step 7: Add the gate test** — `tests/server/auth-gate-selected.test.ts`:

```ts
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('next/navigation', () => ({ redirect: vi.fn(() => { throw new Error('REDIRECT'); }) }));
vi.mock('@/server/auth', () => ({ auth: vi.fn() }));
vi.mock('@/server/db/queries', () => ({
  readUserProfile: vi.fn(),
  getActiveGoal: vi.fn(),
  getSelectedGoal: vi.fn(),
}));

import { auth } from '@/server/auth';
import { readUserProfile, getActiveGoal, getSelectedGoal } from '@/server/db/queries';
import { requireOnboarded } from '@/server/auth-gate';

beforeEach(() => vi.resetAllMocks());

it('returns activeGoalId and selectedGoalId; they match when no draft is open', async () => {
  vi.mocked(auth).mockResolvedValue({ user: { id: 'u1', email: 'a@b.c' } } as never);
  vi.mocked(readUserProfile).mockResolvedValue({ data: { notes: 'x' } } as never);
  vi.mocked(getActiveGoal).mockResolvedValue({ id: 'g-active' } as never);
  vi.mocked(getSelectedGoal).mockResolvedValue({ id: 'g-active' } as never);
  const r = await requireOnboarded();
  expect(r).toMatchObject({ activeGoalId: 'g-active', selectedGoalId: 'g-active' });
});

it('selectedGoalId is the draft id when a draft is open', async () => {
  vi.mocked(auth).mockResolvedValue({ user: { id: 'u1', email: 'a@b.c' } } as never);
  vi.mocked(readUserProfile).mockResolvedValue({ data: { notes: 'x' } } as never);
  vi.mocked(getActiveGoal).mockResolvedValue({ id: 'g-active' } as never);
  vi.mocked(getSelectedGoal).mockResolvedValue({ id: 'g-draft', status: 'draft' } as never);
  const r = await requireOnboarded();
  expect(r).toMatchObject({ activeGoalId: 'g-active', selectedGoalId: 'g-draft' });
});
```

- [ ] **Step 8: Run the full unit suite + tsc** (this is the no-op proof)

Run: `pnpm exec vitest run` → PASS (existing `context.test.ts` still green).
Run: `pnpm exec tsc --noEmit` → PASS.
Run: `pnpm lint` → PASS.

- [ ] **Step 9: Commit**

```bash
git add src/server/auth-gate.ts src/server/agent/context.ts src/app tests/server/auth-gate-selected.test.ts
git commit -m "agent: resolve view paths via getSelectedGoal (falls back to active)"
```

### Task 1.4: e2e — Phase-1 regression (single-goal still works end to end)

**Files:**
- Modify: `e2e/walkthrough.spec.ts` (add one spec)

- [ ] **Step 1: Add a spec** asserting that with the seed route a single active goal renders today/plan and chat reads stay scoped:

```ts
test('multi-goal P1: seeded active goal renders today + plan (no behavior change)', async ({ page }) => {
  await devLogin(page, 'mg-p1');
  const res = await page.request.post('/api/dev/seed-goal', {
    data: { name: 'Cel jeden', status: 'active', profileNotes: 'testowy profil' },
  });
  expect(res.ok()).toBeTruthy();
  await page.goto('/today');
  await expect(page).toHaveURL(/\/today$/); // not redirected to /chat
  await page.goto('/plan');
  await expect(page.getByRole('heading', { name: 'Plan' })).toBeVisible();
});
```

- [ ] **Step 2: Run e2e**

Run: `pnpm test:e2e -- --grep "multi-goal P1"`
Expected: PASS. (If the seed route 404s, confirm `AUTH_DEV_LOGIN=true` in the e2e env — it is, per `scripts/e2e.ts`.)

- [ ] **Step 3: Commit**

```bash
git add e2e/walkthrough.spec.ts
git commit -m "test: e2e regression for selected-goal plumbing (single goal unchanged)"
```

---

# Phase 2 — Goal lifecycle: switch, draft, establish

Phase outcome: a user can start a new-goal draft (empty workspace), abandon it, switch between existing goals, and establish a draft into an active goal — all server-side, chat always attached to a real goal id.

### Task 2.1: `switchToGoal` + `setSelectedGoal` (server ops)

**Files:**
- Create: `src/server/goals/state.ts`
- Test: `tests/server/goals/state.test.ts`

**Interfaces:**
- Consumes: `db`, `goals`, `userState`, `getActiveGoal`, `setSelectedGoalId`, `getGoalById`, `chatMessages`.
- Produces:
  - `switchToGoal(userId, goalId)`: in one transaction — if a draft is currently selected, delete it + its chat (abandon); demote the current active goal to `paused`; set the target goal `active`; bump its `lastActivityAt`; set the pointer to it. Throws if `goalId` not owned or is a draft.
  - `setSelectedGoal(userId, goalId)`: thin wrapper around `setSelectedGoalId` for callers that only move the pointer.

- [ ] **Step 1: Write failing tests** — `tests/server/goals/state.test.ts`, using the `dbCalls` transaction-mock pattern from `tests/server/agent/tools/goal.test.ts`:

```ts
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const dbCalls: { kind: string; args?: unknown }[] = [];
vi.mock('@/server/db/client', () => {
  const db = {
    update: () => ({ set: (v: unknown) => ({ where: () => { dbCalls.push({ kind: 'update', args: v }); return Promise.resolve(); } }) }),
    delete: () => ({ where: () => { dbCalls.push({ kind: 'delete' }); return Promise.resolve(); } }),
    insert: () => ({ values: (v: unknown) => ({ onConflictDoUpdate: () => { dbCalls.push({ kind: 'upsert', args: v }); return Promise.resolve(); } }) }),
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(db),
  };
  return { db };
});
vi.mock('@/server/db/queries', () => ({
  getActiveGoal: vi.fn(),
  getGoalById: vi.fn(),
  getSelectedGoal: vi.fn(),
  setSelectedGoalId: vi.fn(),
}));

import { getActiveGoal, getGoalById, getSelectedGoal } from '@/server/db/queries';
import { switchToGoal } from '@/server/goals/state';

beforeEach(() => { dbCalls.length = 0; vi.resetAllMocks(); });

describe('switchToGoal', () => {
  it('pauses the prior active goal and activates the target', async () => {
    vi.mocked(getGoalById).mockResolvedValue({ id: 'g-target', userId: 'u1', status: 'paused' } as never);
    vi.mocked(getSelectedGoal).mockResolvedValue({ id: 'g-active', status: 'active' } as never);
    vi.mocked(getActiveGoal).mockResolvedValue({ id: 'g-active', status: 'active' } as never);
    await switchToGoal('u1', 'g-target');
    const kinds = dbCalls.map((c) => c.kind);
    expect(kinds).toContain('update'); // pause active + activate target
  });

  it('abandons a selected draft (deletes it + its chat) before switching', async () => {
    vi.mocked(getGoalById).mockResolvedValue({ id: 'g-target', userId: 'u1', status: 'paused' } as never);
    vi.mocked(getSelectedGoal).mockResolvedValue({ id: 'g-draft', status: 'draft' } as never);
    vi.mocked(getActiveGoal).mockResolvedValue(null as never);
    await switchToGoal('u1', 'g-target');
    expect(dbCalls.some((c) => c.kind === 'delete')).toBe(true); // draft chat + draft row deleted
  });

  it('rejects switching to a goal the user does not own', async () => {
    vi.mocked(getGoalById).mockResolvedValue(null as never);
    await expect(switchToGoal('u1', 'nope')).rejects.toThrow();
  });
});
```

- [ ] **Step 2: Run → fail** (`switchToGoal` not defined).

Run: `pnpm exec vitest run tests/server/goals/state.test.ts` → FAIL.

- [ ] **Step 3: Implement** `src/server/goals/state.ts`:

```ts
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { goals, chatMessages, userState } from '@/server/db/schema';
import { getActiveGoal, getGoalById, getSelectedGoal, setSelectedGoalId } from '@/server/db/queries';

export async function setSelectedGoal(userId: string, goalId: string | null) {
  await setSelectedGoalId(userId, goalId);
}

// Explicit user switch: select an existing (non-draft) goal as the active one. If a draft is
// currently open, abandoning it (delete row + its chat) is part of the switch. One transaction.
export async function switchToGoal(userId: string, goalId: string): Promise<void> {
  const target = await getGoalById(userId, goalId);
  if (!target) throw new Error('goal not found');
  if (target.status === 'draft') throw new Error('cannot switch to a draft');

  const [selected, active] = await Promise.all([getSelectedGoal(userId), getActiveGoal(userId)]);

  await db.transaction(async (tx) => {
    // Abandon an open draft first (no FK on chat_messages.goal_id → delete chat explicitly).
    if (selected && selected.status === 'draft') {
      await tx.delete(chatMessages).where(eq(chatMessages.goalId, selected.id));
      await tx.delete(goals).where(eq(goals.id, selected.id));
    }
    if (active && active.id !== target.id) {
      await tx.update(goals).set({ status: 'paused' }).where(eq(goals.id, active.id));
    }
    await tx
      .update(goals)
      .set({ status: 'active', lastActivityAt: new Date() })
      .where(eq(goals.id, target.id));
    await tx
      .insert(userState)
      .values({ userId, selectedGoalId: target.id, updatedAt: new Date() })
      .onConflictDoUpdate({ target: userState.userId, set: { selectedGoalId: target.id, updatedAt: new Date() } });
  });
}
```

(`isNull` import is used in Task 2.2; keep imports tidy per task.)

- [ ] **Step 4: Run → pass** + tsc.

Run: `pnpm exec vitest run tests/server/goals/state.test.ts` → PASS.
Run: `pnpm exec tsc --noEmit` → PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/goals/state.ts tests/server/goals/state.test.ts
git commit -m "agent: switchToGoal (pause prior, activate target, abandon any open draft)"
```

### Task 2.2: `startNewGoalDraft` + `abandonDraft`

**Files:**
- Modify: `src/server/goals/state.ts`
- Test: `tests/server/goals/state.test.ts` (extend)

**Interfaces:**
- Produces:
  - `startNewGoalDraft(userId)`: if a draft already exists, return it (no-op idempotency); else insert a `goals` row `{ status:'draft', name:'' }`, point `user_state` at it, return `{ goalId }`. Does NOT touch the current active goal.
  - `abandonDraft(userId)`: if the selected goal is a draft, delete it + its chat, then point `user_state` back at the active goal (or null).
  - `getDraftGoal(userId)` (query helper, add to queries.ts): the user's `status='draft'` row | null.

- [ ] **Step 1: Add `getDraftGoal` to `queries.ts`:**

```ts
export async function getDraftGoal(userId: string) {
  const rows = await db
    .select()
    .from(goals)
    .where(and(eq(goals.userId, userId), eq(goals.status, 'draft')))
    .limit(1);
  return rows[0] ?? null;
}
```

- [ ] **Step 2: Write failing tests** (extend `state.test.ts`):

```ts
import { startNewGoalDraft, abandonDraft } from '@/server/goals/state';
import { getDraftGoal } from '@/server/db/queries';
// add getDraftGoal to the @/server/db/queries vi.mock factory above.

describe('startNewGoalDraft', () => {
  it('creates a draft and points the pointer at it when none exists', async () => {
    vi.mocked(getDraftGoal).mockResolvedValue(null as never);
    const r = await startNewGoalDraft('u1');
    expect(r.goalId).toBeTruthy();
    expect(dbCalls.some((c) => c.kind === 'insert' || c.kind === 'upsert')).toBe(true);
  });
  it('is a no-op when a draft already exists (returns it)', async () => {
    vi.mocked(getDraftGoal).mockResolvedValue({ id: 'g-existing-draft', status: 'draft' } as never);
    const r = await startNewGoalDraft('u1');
    expect(r.goalId).toBe('g-existing-draft');
  });
});
```

- [ ] **Step 3: Implement** (append to `state.ts`):

```ts
export async function startNewGoalDraft(userId: string): Promise<{ goalId: string }> {
  const existing = await getDraftGoal(userId);
  if (existing) {
    await setSelectedGoalId(userId, existing.id);
    return { goalId: existing.id };
  }
  const inserted = await db.insert(goals).values({ userId, name: '', status: 'draft' }).returning({ id: goals.id });
  const goalId = inserted[0]!.id;
  await setSelectedGoalId(userId, goalId);
  return { goalId };
}

export async function abandonDraft(userId: string): Promise<void> {
  const selected = await getSelectedGoal(userId);
  if (!selected || selected.status !== 'draft') return;
  const active = await getActiveGoal(userId);
  await db.transaction(async (tx) => {
    await tx.delete(chatMessages).where(eq(chatMessages.goalId, selected.id));
    await tx.delete(goals).where(eq(goals.id, selected.id));
    await tx
      .insert(userState)
      .values({ userId, selectedGoalId: active?.id ?? null, updatedAt: new Date() })
      .onConflictDoUpdate({ target: userState.userId, set: { selectedGoalId: active?.id ?? null, updatedAt: new Date() } });
  });
}
```

(Add `getDraftGoal` to the `state.ts` import from queries.)

- [ ] **Step 4: Run → pass** + tsc. **Step 5: Commit**

```bash
git add src/server/goals/state.ts src/server/db/queries.ts tests/server/goals/state.test.ts
git commit -m "agent: startNewGoalDraft + abandonDraft (draft as a goals row)"
```

### Task 2.3: Rework `create_goal` → establish from draft

**Files:**
- Modify: `src/server/agent/tools/goal.ts`
- Test: `tests/server/agent/tools/goal.test.ts` (rewrite expectations)

**Interfaces:**
- Consumes: `getDraftGoal`, `getActiveGoal`, `setSelectedGoalId`.
- Produces: `create_goal` execute now promotes the user's draft to active. Input `{ name, statement?, target?, target_date? }` (the `replace_active` field is removed). Behavior: require a draft to exist (else `{ error }`); in a transaction — pause any active goal, set the draft `status='active'` + `name`/`targetDate` + bump activity, seed `goal_profile`+`goal_workbook` for it, point `user_state` at it. Chat already lives on the draft id, so there is **no NULL-chat adoption step**. Returns `{ ok: true, goal_id }`.

- [ ] **Step 1: Update the tests** in `tests/server/agent/tools/goal.test.ts`. Replace the existing cases with establish-from-draft expectations (mock `getDraftGoal`/`getActiveGoal`):

```ts
vi.mock('@/server/db/queries', () => ({
  getDraftGoal: vi.fn(),
  getActiveGoal: vi.fn(),
  setSelectedGoalId: vi.fn(),
}));
import { getDraftGoal, getActiveGoal } from '@/server/db/queries';

it('refuses when there is no draft to establish', async () => {
  vi.mocked(getDraftGoal).mockResolvedValueOnce(null);
  const r = await createGoalTool.execute({ name: 'X' }, { userId: 'u1', invocationContext: 'chat' });
  expect(r).toMatchObject({ error: expect.stringContaining('draft') });
  expect(dbCalls).toHaveLength(0);
});

it('promotes the draft to active, seeds profile+workbook, no chat-adoption update', async () => {
  vi.mocked(getDraftGoal).mockResolvedValueOnce({ id: 'g-draft', status: 'draft' } as never);
  vi.mocked(getActiveGoal).mockResolvedValueOnce(null);
  const r = await createGoalTool.execute(
    { name: 'OAC w 9 mies', statement: 'Podciągnięcie na jednej ręce', target_date: '2027-02-21' },
    { userId: 'u1', invocationContext: 'chat' },
  );
  expect(r).toMatchObject({ ok: true, goal_id: 'g-draft' });
  const kinds = dbCalls.map((c) => c.kind);
  // update draft→active, insert goal_profile, insert goal_workbook. NO chat backfill update.
  expect(kinds).toEqual(['update', 'insert', 'insert']);
});

it('pauses a prior active goal when establishing', async () => {
  vi.mocked(getDraftGoal).mockResolvedValueOnce({ id: 'g-draft', status: 'draft' } as never);
  vi.mocked(getActiveGoal).mockResolvedValueOnce({ id: 'g-old', status: 'active' } as never);
  await createGoalTool.execute({ name: 'New' }, { userId: 'u1', invocationContext: 'chat' });
  const kinds = dbCalls.map((c) => c.kind);
  expect(kinds[0]).toBe('update'); // pause old
  expect(kinds).toContain('insert'); // seed profile + workbook
});
```

- [ ] **Step 2: Run → fail.** **Step 3: Rewrite** `createGoalTool.execute` in `src/server/agent/tools/goal.ts`:

```ts
import { Type, type Schema } from '@google/genai';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/server/db/client';
import { goals, goalProfile, goalWorkbook, userState } from '@/server/db/schema';
import { getActiveGoal, getDraftGoal } from '@/server/db/queries';
import type { ToolDef } from '@/server/agent/types';

const CreateGoalInputSchema = z
  .object({
    name: z.string().min(1),
    statement: z.string().optional(),
    target: z.unknown().optional(),
    target_date: z.string().optional(),
  })
  .strict();

const parameters: Schema = {
  type: Type.OBJECT,
  description:
    "Establish the user's new goal from the in-progress draft. Call this ONCE you and the user " +
    'have agreed on the concrete goal (name + ideally a measurable target). It activates the goal ' +
    'and pauses any prior active goal. There must be an open draft (the user pressed "Nowy cel" or ' +
    'is in first onboarding) — you do not create goals out of thin air.',
  properties: {
    name: { type: Type.STRING, description: 'Krótka nazwa celu (Polish).' },
    statement: { type: Type.STRING, description: 'Pełne sformułowanie celu (Polish).' },
    target_date: { type: Type.STRING, description: 'YYYY-MM-DD (optional).' },
  },
  required: ['name'],
};

export const createGoalTool: ToolDef = {
  name: 'create_goal',
  description:
    "Establish the user's next goal from the current draft conversation (activates it, pauses any " +
    'prior active goal). Only call after the goal is actually agreed.',
  parameters,
  async execute(input, ctx) {
    const parsed = CreateGoalInputSchema.parse(input);
    const draft = await getDraftGoal(ctx.userId);
    if (!draft) {
      return {
        error:
          'No draft goal to establish. A goal is created from an in-progress draft (the user pressed ' +
          '"Nowy cel" or is onboarding). Do not call create_goal otherwise — just keep talking.',
      };
    }
    const prior = await getActiveGoal(ctx.userId);
    return await db.transaction(async (tx) => {
      if (prior) await tx.update(goals).set({ status: 'paused' }).where(eq(goals.id, prior.id));
      await tx
        .update(goals)
        .set({ status: 'active', name: parsed.name, targetDate: parsed.target_date ?? null, lastActivityAt: new Date() })
        .where(eq(goals.id, draft.id));
      await tx.insert(goalProfile).values({ goalId: draft.id, data: { statement: parsed.statement ?? parsed.name, target: parsed.target } });
      await tx.insert(goalWorkbook).values({ goalId: draft.id, markdown: '' });
      await tx
        .insert(userState)
        .values({ userId: ctx.userId, selectedGoalId: draft.id, updatedAt: new Date() })
        .onConflictDoUpdate({ target: userState.userId, set: { selectedGoalId: draft.id, updatedAt: new Date() } });
      return { ok: true, goal_id: draft.id };
    });
  },
};
```

Note: the loop re-queries `getActiveGoal` after `create_goal` (`loop.ts:179`) so same-turn goal-scoped tools see the now-active goal — unchanged and still correct.

- [ ] **Step 4: Run → pass** + tsc + full suite. **Step 5: Commit**

```bash
git add src/server/agent/tools/goal.ts tests/server/agent/tools/goal.test.ts
git commit -m "agent: create_goal establishes the draft into the active goal"
```

### Task 2.4: Chat-route draft bootstrap (first onboarding never lands on NULL)

**Files:**
- Modify: `src/app/api/chat/route.ts`
- Test: extend the route's behavior is covered by e2e (Task 2.6); add a focused unit test if a route test harness exists, else rely on e2e.

**Interfaces:**
- Consumes: `getSelectedGoal`, `startNewGoalDraft`, `touchGoalActivity`.
- Produces: when a POST arrives and the user has **no selected goal and no active goal** (brand-new user), the route calls `startNewGoalDraft(userId)` and uses that draft id as `selectedGoalId` for this turn — so the first message attaches to a real goal id. After persisting messages, `touchGoalActivity(selectedGoalId)` keeps recency fresh.

- [ ] **Step 1: Edit the route.** After resolving the session/terms and before resolving the goal:

```ts
import { getSelectedGoal, hasAcceptedCurrentTerms, touchGoalActivity } from '@/server/db/queries';
import { startNewGoalDraft } from '@/server/goals/state';
// ...
let selected = await getSelectedGoal(userId);
if (!selected) {
  // Brand-new user (no active goal, no draft). Bootstrap a draft so onboarding chat
  // attaches to a real goal id — never NULL.
  const { goalId } = await startNewGoalDraft(userId);
  selected = await getSelectedGoal(userId);
  void goalId;
}
const selectedGoalId = selected?.id;
```

Then replace the prior `const activeGoalId = active?.id;` usage throughout the handler with `selectedGoalId` (the `getActiveGoal`/`exItem` parallel fetch from Task 1.3 Step 5 becomes a `getSelectedGoal` + exItem fetch; the message stamping and `runAgent({ activeGoalId: selectedGoalId })` use `selectedGoalId`). After both `db.insert(chatMessages)` calls, if `selectedGoalId` is set, `await touchGoalActivity(selectedGoalId)`.

- [ ] **Step 2: Verify** tsc + full unit suite + lint. (Behavior for existing users is unchanged; new users get a draft instead of NULL chat.)

Run: `pnpm exec tsc --noEmit && pnpm exec vitest run && pnpm lint` → PASS.

- [ ] **Step 3: Commit**

```bash
git add src/app/api/chat/route.ts
git commit -m "chat: bootstrap a draft goal on first message so chat never lands on NULL"
```

### Task 2.5: e2e — draft lifecycle (create → persist → abandon)

**Files:**
- Create: `e2e/multi-goal.spec.ts`

- [ ] **Step 1: Write the spec** (drives the real server ops via the seed route + a small set of dev actions; the draft itself we exercise through the chat route's bootstrap, then abandon via switching to a seeded goal):

```ts
import { test, expect } from '@playwright/test';
import { devLogin, chatSendButton } from './helpers';

test.describe('multi-goal lifecycle', () => {
  test('first message bootstraps a draft; establishing keeps the chat', async ({ page }) => {
    await devLogin(page, 'mg-draft');
    // First onboarding message → route bootstraps a draft, chat attaches to it.
    await page.getByPlaceholder('Napisz wiadomość...').fill('Cześć, chcę zacząć nowy cel');
    await chatSendButton(page).click();
    await expect(page.getByText('Cześć, chcę zacząć nowy cel')).toBeVisible();
    await expect(page.getByText(/\[MOCK\]/)).toBeVisible({ timeout: 15_000 });
    // Reload: the draft chat persists (server-side), proving it isn't NULL-stranded.
    await page.reload();
    await expect(page.getByText('Cześć, chcę zacząć nowy cel')).toBeVisible();
  });

  test('switching to another goal abandons an open draft', async ({ page }) => {
    const email = await devLogin(page, 'mg-abandon');
    // Seed a real paused goal to switch to.
    await page.request.post('/api/dev/seed-goal', { data: { name: 'Cel A', status: 'paused', profileNotes: 'p' } });
    // Open a draft via a first message.
    await page.goto('/chat');
    await page.getByPlaceholder('Napisz wiadomość...').fill('nowy pomysł na cel');
    await chatSendButton(page).click();
    await expect(page.getByText('nowy pomysł na cel')).toBeVisible({ timeout: 15_000 });
    // Switch to Cel A (Phase 3 wires the UI; here drive the action route directly once it exists).
    // Placeholder until Task 3.1: assert the draft message is gone after a switch.
    void email;
  });
});
```

(The second test's switch step is completed in Task 3.1 once the switcher action exists; until then keep it `test.fixme` or assert only the draft-persist half. Mark with `test.fixme(...)` to avoid a red bar mid-phase.)

- [ ] **Step 2: Run** `pnpm test:e2e -- --grep "multi-goal lifecycle"` → first test PASS. **Step 3: Commit**

```bash
git add e2e/multi-goal.spec.ts
git commit -m "test: e2e for draft bootstrap + persistence"
```

---

# Phase 3 — Header switcher UI + draft empty-workspace + resume

### Task 3.1: Server actions for the switcher

**Files:**
- Create: `src/server/goals/actions.ts`
- Test: `tests/server/goals/actions.test.ts` (thin — assert they call the ops + redirect)

**Interfaces:**
- Consumes: `switchToGoal`, `startNewGoalDraft`, `requireSession`.
- Produces (all `'use server'`):
  - `switchGoalAction(goalId: string)` → `switchToGoal` + `redirect('/today')`.
  - `newGoalAction()` → `startNewGoalDraft` + `redirect('/chat')`.

- [ ] **Step 1: Implement** `src/server/goals/actions.ts`:

```ts
'use server';
import { redirect } from 'next/navigation';
import { requireSession } from '@/server/auth-gate';
import { switchToGoal, startNewGoalDraft } from '@/server/goals/state';

export async function switchGoalAction(goalId: string): Promise<void> {
  const { userId } = await requireSession();
  await switchToGoal(userId, goalId);
  redirect('/today');
}

export async function newGoalAction(): Promise<void> {
  const { userId } = await requireSession();
  await startNewGoalDraft(userId);
  redirect('/chat');
}
```

- [ ] **Step 2: Test** (mock the ops + `next/navigation` redirect + `requireSession`), assert each action calls its op with the right args. Run → pass. **Step 3: Commit**

```bash
git add src/server/goals/actions.ts tests/server/goals/actions.test.ts
git commit -m "agent: server actions for goal switch + new-goal draft"
```

### Task 3.2: `GoalSwitcher` component + header wiring + strings

**Files:**
- Create: `src/ui/nav/GoalSwitcher.tsx`
- Modify: `src/app/(app)/layout.tsx`, `messages/pl.json`
- Test: `tests/ui/GoalSwitcher.test.tsx`

**Interfaces:**
- Consumes: `listUserGoals`, `getSelectedGoal` (layout), `switchGoalAction`, `newGoalAction`.
- Produces: `GoalSwitcher` (client) props `{ goals: { id, name, status, completedAt, lastActivityAt }[], selected: { id, name, status } | null, switchAction: (goalId: string) => Promise<void>, newGoalAction: () => Promise<void> }`. Renders the trigger (selected name, or the "new goal" label for a draft) + a dropdown: active pinned, paused by recency, completed group (✓), and a "Nowy cel" entry.

- [ ] **Step 1: Add strings** to `messages/pl.json` under a new `GoalSwitcher` namespace:

```json
"GoalSwitcher": {
  "newGoal": "Nowy cel",
  "draftLabel": "Nowy cel (szkic)",
  "active": "aktywny",
  "completed": "ukończony",
  "lastActive": "ostatnio aktywny",
  "open": "Zmień cel"
}
```

- [ ] **Step 2: Write a failing component test** — `tests/ui/GoalSwitcher.test.tsx` (jsdom; render with `NextIntlClientProvider` using the real `pl` messages or a stub). Assert: the selected goal name shows in the trigger; opening reveals a "Nowy cel" item; a completed goal renders with the completed label.

```tsx
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { GoalSwitcher } from '@/ui/nav/GoalSwitcher';

const messages = { GoalSwitcher: { newGoal: 'Nowy cel', draftLabel: 'Nowy cel (szkic)', active: 'aktywny', completed: 'ukończony', lastActive: 'ostatnio aktywny', open: 'Zmień cel' } };

it('shows the selected goal name in the trigger', () => {
  render(
    <NextIntlClientProvider locale="pl" messages={messages}>
      <GoalSwitcher
        goals={[{ id: 'g1', name: 'Podciąganie OAC', status: 'active', completedAt: null, lastActivityAt: new Date().toISOString() }]}
        selected={{ id: 'g1', name: 'Podciąganie OAC', status: 'active' }}
        switchAction={vi.fn()}
        newGoalAction={vi.fn()}
      />
    </NextIntlClientProvider>,
  );
  expect(screen.getByText('Podciąganie OAC')).toBeInTheDocument();
});
```

- [ ] **Step 3: Implement** `src/ui/nav/GoalSwitcher.tsx` (client; use the existing shadcn dropdown primitive — check `src/components/ui/` for `dropdown-menu`; if absent, a `details/summary` or a Base UI menu following `AccountMenu.tsx`'s pattern). The trigger label = `selected.status === 'draft' ? t('draftLabel') : (selected?.name ?? t('newGoal'))`. The list groups by: `status==='active'` (pinned), `completedAt != null` (completed group, ✓ + `t('completed')`), else paused (with `t('lastActive')` + a relative date). Each row calls `switchAction(goal.id)` in a transition; the footer "Nowy cel" calls `newGoalAction()`. Follow `AccountMenu.tsx` for the server-action-in-client-component pattern (`<form action={...}>` or `startTransition`).

- [ ] **Step 4: Wire into `layout.tsx`** — fetch `listUserGoals` + reuse `selected` (Task 1.3 Step 4), render `<GoalSwitcher .../>` in the header where the static `appTitle` span is (keep `appTitle` as a fallback when there are zero goals):

```tsx
import { GoalSwitcher } from '@/ui/nav/GoalSwitcher';
import { listUserGoals } from '@/server/db/queries';
import { switchGoalAction, newGoalAction } from '@/server/goals/actions';
// in the component:
const userGoals = await listUserGoals(session.user.id);
// header left slot:
<GoalSwitcher
  goals={userGoals.map((g) => ({ id: g.id, name: g.name, status: g.status, completedAt: g.completedAt?.toISOString() ?? null, lastActivityAt: g.lastActivityAt.toISOString() }))}
  selected={selected ? { id: selected.id, name: selected.name, status: selected.status } : null}
  switchAction={switchGoalAction}
  newGoalAction={newGoalAction}
/>
```

- [ ] **Step 5: Run** component test + tsc + lint → PASS. **Step 6: Commit**

```bash
git add src/ui/nav/GoalSwitcher.tsx src/app/(app)/layout.tsx messages/pl.json tests/ui/GoalSwitcher.test.tsx
git commit -m "ui: header goal switcher (active pinned, paused by recency, completed group, Nowy cel)"
```

### Task 3.3: Resume → goal-aware reconcile opener

**Files:**
- Modify: `src/server/jobs/prompts.ts`, `src/app/api/chat/reconcile/route.ts`, `src/ui/today/UnclosedDaysBanner.tsx` (+ a string)
- Test: `tests/server/jobs/comeback-prompt.test.ts` (extend) or new `tests/server/jobs/resume-prompt.test.ts`

**Interfaces:**
- Produces: `buildResumeOpenerPrompt({ goalName, unclosedDateCount, earliestDate, daysSinceActive })` — a variant opener that greets back into a specific goal ("wróćmy do celu: <goalName> — minęło <N> dni..."). The reconcile route accepts an optional signal (a `?reconcile=resume` flag forwarded from the banner, or detection: a large `daysSinceActive`) and picks the resume opener.

- [ ] **Step 1: Write the prompt + test.** Add `buildResumeOpenerPrompt` to `prompts.ts` (Polish text mirroring `buildComebackOpenerPrompt`'s structure but naming the goal and the gap). Test asserts the returned string contains the goal name and the day count.

- [ ] **Step 2: Wire the route.** In `reconcile/route.ts`, read the resume signal (pass it via the POST body or detect from `daysSinceActive = todayLocalIso() - active.lastActivityAt`). When resuming, use `buildResumeOpenerPrompt`; else keep `buildComebackOpenerPrompt`. (Keep the existing stale-banner + double-opener guards.)

- [ ] **Step 3: Banner variant (optional polish).** The default `/chat?reconcile=1` deep link already fires the comeback opener on a resumed goal (it has unclosed days). For the goal-aware greeting, after a `switchGoalAction` redirect to `/today`, the banner can link to `/chat?reconcile=resume`. Update `UnclosedDaysBanner` to accept a `variant` prop or add a second banner; minimal: leave the existing banner as-is (comeback opener still works) and treat the resume greeting as a nice-to-have. If implementing, add the `reconcile=resume` branch to `ChatPanel`'s effect (it currently checks `=== '1'`).

- [ ] **Step 4: Run** tests + tsc → PASS. **Step 5: Commit**

```bash
git add src/server/jobs/prompts.ts src/app/api/chat/reconcile/route.ts src/ui/today/UnclosedDaysBanner.tsx messages/pl.json tests/server/jobs/
git commit -m "chat: goal-aware resume opener reusing the reconcile flow"
```

### Task 3.4: e2e — switcher + resume + draft-abandon

**Files:**
- Modify: `e2e/multi-goal.spec.ts` (finish the Task 2.5 fixme + add switcher/resume)

- [ ] **Step 1: Complete the abandon test** — open a draft, then click the switcher → a seeded goal, assert the draft chat is gone and the seeded goal's view shows.
- [ ] **Step 2: Add a switcher test** — seed two goals (one active, one paused), open the dropdown, assert both names appear with correct grouping; switch to the paused one; assert URL `/today` and that the header trigger now shows the switched goal name.
- [ ] **Step 3: Add a resume test** — seed a paused goal with `lastActivityDaysAgo: 30` and a `seed-plan-item` in the past (so it has unclosed days), switch to it, assert `/today` shows the `UnclosedDaysBanner` ("Domknijmy ostatnie dni").

```ts
test('switcher lists goals and switching changes the active view', async ({ page }) => {
  await devLogin(page, 'mg-switch');
  await page.request.post('/api/dev/seed-goal', { data: { name: 'Cel aktywny', status: 'active', profileNotes: 'p' } });
  await page.request.post('/api/dev/seed-goal', { data: { name: 'Cel wstrzymany', status: 'paused', lastActivityDaysAgo: 10 } });
  await page.goto('/today');
  await page.getByRole('button', { name: /Zmień cel|Cel aktywny/ }).click();
  await expect(page.getByText('Cel wstrzymany')).toBeVisible();
  await page.getByText('Cel wstrzymany').click();
  await expect(page).toHaveURL(/\/today$/);
  await expect(page.getByText('Cel wstrzymany')).toBeVisible(); // now the trigger label
});
```

- [ ] **Step 4: Run** `pnpm test:e2e -- --grep "multi-goal"` → PASS. **Step 5: Commit**

```bash
git add e2e/multi-goal.spec.ts
git commit -m "test: e2e for goal switcher, resume banner, and draft abandon"
```

---

# Phase 4 — `complete_goal` + completion detection

### Task 4.1: `complete_goal` tool

**Files:**
- Create: `src/server/agent/tools/complete-goal.ts`
- Modify: `src/server/agent/tools/index.ts`
- Test: `tests/server/agent/tools/complete-goal.test.ts`

**Interfaces:**
- Produces: `complete_goal` tool. Input `{ note?: string }`. Sets `completed_at = now()` on `ctx.activeGoalId` **only if not already set** (idempotent), leaves `status` unchanged, returns `{ ok: true, already?: boolean }`. Throws if no active goal.

- [ ] **Step 1: Write failing test:**

```ts
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
const dbCalls: { kind: string; args?: unknown }[] = [];
vi.mock('@/server/db/client', () => ({
  db: { update: () => ({ set: (v: unknown) => ({ where: () => { dbCalls.push({ kind: 'update', args: v }); return Promise.resolve(); } }) }),
        select: () => ({ from: () => ({ where: () => ({ limit: () => Promise.resolve([{ completedAt: null }]) }) }) }) },
}));
import { completeGoalTool } from '@/server/agent/tools/complete-goal';
beforeEach(() => { dbCalls.length = 0; });

it('throws without an active goal', async () => {
  await expect(completeGoalTool.execute({}, { userId: 'u1', invocationContext: 'chat' })).rejects.toThrow();
});
it('sets completed_at and leaves status alone', async () => {
  const r = await completeGoalTool.execute({ note: 'OAC done' }, { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day' });
  expect(r).toMatchObject({ ok: true });
  const upd = dbCalls.find((c) => c.kind === 'update');
  expect(upd?.args).toMatchObject({ completedAt: expect.any(Date) });
  expect((upd?.args as Record<string, unknown>).status).toBeUndefined();
});
```

- [ ] **Step 2: Run → fail. Step 3: Implement** `src/server/agent/tools/complete-goal.ts`:

```ts
import { Type, type Schema } from '@google/genai';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/server/db/client';
import { goals } from '@/server/db/schema';
import { getGoalById } from '@/server/db/queries';
import type { ToolDef } from '@/server/agent/types';

const Input = z.object({ note: z.string().optional() }).strict();

const parameters: Schema = {
  type: Type.OBJECT,
  description:
    'Mark the active goal as ACHIEVED. Use when the logged activity shows the user reached the ' +
    'target (a milestone). This celebrates the goal — it does NOT end or switch it; the user keeps ' +
    'training it until they choose a new goal. Idempotent.',
  properties: { note: { type: Type.STRING, description: 'Optional short Polish note for the record.' } },
};

export const completeGoalTool: ToolDef = {
  name: 'complete_goal',
  description:
    'Mark the active goal achieved (sets a completion milestone, celebrates). Does not deactivate or ' +
    'switch the goal. Use it the moment logged activity shows the target was hit.',
  parameters,
  async execute(input, ctx) {
    Input.parse(input);
    if (!ctx.activeGoalId) throw new Error('no active goal to complete');
    const existing = await getGoalById(ctx.userId, ctx.activeGoalId);
    if (existing?.completedAt) return { ok: true, already: true };
    await db.update(goals).set({ completedAt: new Date() }).where(eq(goals.id, ctx.activeGoalId));
    return { ok: true };
  },
};
```

- [ ] **Step 4: Register** in `tools/index.ts` (import + add to `allTools`, in the "Profile / goal" group):

```ts
import { completeGoalTool } from './complete-goal';
// ...add after createGoalTool:
  completeGoalTool,
```

- [ ] **Step 5: Run → pass** + tsc + full suite. **Step 6: Commit**

```bash
git add src/server/agent/tools/complete-goal.ts src/server/agent/tools/index.ts tests/server/agent/tools/complete-goal.test.ts
git commit -m "agent: complete_goal tool (sets completed_at milestone, idempotent)"
```

### Task 4.2: Completion detection in close_day

**Files:**
- Modify: `src/server/jobs/prompts.ts` (`buildCloseDayPrompt`)
- Modify: `src/server/agent/prompts/system.en.md` (advertise `complete_goal`)
- Test: `tests/server/jobs/close-day-prompt.test.ts` (assert the new instruction text is present)

- [ ] **Step 1: Add a completion-detection step** to `buildCloseDayPrompt`'s Polish task list (a new step before the proactive-message step): instruct the coach to call `complete_goal` if the day's logged activity shows the target was reached, and to make the proactive message celebratory in that case. Keep it one concise step.
- [ ] **Step 2: Advertise the tool** in `system.en.md`'s tools section (one line, English instruction): when to call `complete_goal` (milestone reached; celebration; not a switch).
- [ ] **Step 3: Test** that `buildCloseDayPrompt(...)` output contains the completion instruction (string match). Run → pass.
- [ ] **Step 4: Commit**

```bash
git add src/server/jobs/prompts.ts src/server/agent/prompts/system.en.md tests/server/jobs/close-day-prompt.test.ts
git commit -m "agent: close_day detects goal completion and celebrates"
```

---

# Phase 5 — Cross-goal knowledge

### Task 5.1: `[OTHER_GOALS]` context block

**Files:**
- Modify: `src/server/agent/context.ts`
- Test: `tests/server/agent/context.test.ts` (extend)

**Interfaces:**
- Consumes: `listOtherGoals`, `readGoalProfile` (for the `outcome` line) — or read `outcome` directly off the goal_profile in a small join helper `listOtherGoalsWithOutcome(userId, limit)` added to queries.
- Produces: an `[OTHER_GOALS]` section listing up to `OTHER_GOALS_LIMIT = 5` non-active, non-draft goals by recency, each: `- <name> — <outcome|statement> — <completed ✓ <date> | ostatnio aktywny <date>>` with `formatLocalTime`-formatted dates.

- [ ] **Step 1: Add `listOtherGoalsWithOutcome`** to `queries.ts` (join `goals` + `goalProfile`, select `goals.name/status/completedAt/lastActivityAt`, `goalProfile.data` for the `outcome`/`statement`), `limit`, ordered by `lastActivityAt desc`.
- [ ] **Step 2: Write failing context test** — extend `context.test.ts`: with two paused goals mocked, the preamble contains `[OTHER_GOALS]` and both goal names; with none, the block is omitted (or shows nothing). Match the test's existing mock style for the queries.
- [ ] **Step 3: Implement** — add `OTHER_GOALS_LIMIT`, fetch `listOtherGoalsWithOutcome(input.userId, OTHER_GOALS_LIMIT)` in the top-level `Promise.all`, and render the block after `[USER_PROFILE]` (before/independent of the active-goal sections, so it shows during a draft too):

```ts
// after the user-profile section push:
if (otherGoals.length > 0) {
  sections.push('[OTHER_GOALS]');
  for (const g of otherGoals) {
    const summary = (g.outcome ?? g.statement ?? '').toString().slice(0, 200) || '(brak opisu)';
    const when = g.completedAt
      ? `ukończony ${formatLocalTime(g.completedAt).slice(0, 10)}`
      : `ostatnio aktywny ${formatLocalTime(g.lastActivityAt).slice(0, 10)}`;
    sections.push(`- ${g.name} — ${summary} — ${when}`);
  }
  sections.push('');
}
```

- [ ] **Step 4: Run → pass** + tsc. **Step 5: Commit**

```bash
git add src/server/agent/context.ts src/server/db/queries.ts tests/server/agent/context.test.ts
git commit -m "agent: [OTHER_GOALS] context block (structured paused-goal index)"
```

### Task 5.2: Outcome-line refresh + dossier distillation in close_day

**Files:**
- Modify: `src/server/jobs/prompts.ts` (`buildCloseDayPrompt`), `src/server/agent/prompts/system.en.md`
- Test: `tests/server/jobs/close-day-prompt.test.ts` (extend)

**Interfaces:** No new tool — distillation reuses `update_user_profile` (dossier in `user_profile.notes`) and `update_goal_profile` (the `outcome` line). The work is prompt discipline.

- [ ] **Step 1: System-prompt durable-fact discipline.** In `system.en.md`, add a short rule: durable, goal-independent facts about the user (injuries, equipment, training capacity, what protocols work, scheduling) go into `user_profile` via `update_user_profile` (the "athlete dossier"), kept tight by rewriting; goal-specific tactics stay in the workbook. Mention `[OTHER_GOALS]` is read-only context.
- [ ] **Step 2: close_day steps.** Add two close_day responsibilities to `buildCloseDayPrompt`: (a) promote any durable fact learned today into `user_profile` (rewrite `notes`, keep it within a soft cap); (b) keep the active goal's one-line outcome current via `update_goal_profile` (set `statement`/an `outcome` summary). Keep concise.
- [ ] **Step 3: Test** the prompt contains the dossier + outcome instructions. Run → pass. **Step 4: Commit**

```bash
git add src/server/jobs/prompts.ts src/server/agent/prompts/system.en.md tests/server/jobs/close-day-prompt.test.ts
git commit -m "agent: close_day distills durable facts to the dossier + refreshes outcome line"
```

### Task 5.3: `read_past_goal` tool

**Files:**
- Create: `src/server/agent/tools/read-past-goal.ts`
- Modify: `src/server/agent/tools/index.ts`, `src/server/agent/prompts/system.en.md`
- Test: `tests/server/agent/tools/read-past-goal.test.ts`

**Interfaces:**
- Consumes: `getGoalById`, `readGoalWorkbook`, `listRecentSessions`.
- Produces: `read_past_goal` tool. Input `{ goal_id: string }`. Returns `{ name, statement, workbook_markdown, recent_sessions }` for a goal the user owns; rejects unowned/active goals are allowed too (read-only). On-demand deep recall.

- [ ] **Step 1: Write failing test** (mock `getGoalById`/`readGoalWorkbook`/`listRecentSessions`): returns the workbook for an owned goal; throws for an unowned goal (`getGoalById` → null).
- [ ] **Step 2: Implement:**

```ts
import { Type, type Schema } from '@google/genai';
import { z } from 'zod';
import { getGoalById, readGoalWorkbook, listRecentSessions } from '@/server/db/queries';
import type { ToolDef } from '@/server/agent/types';

const Input = z.object({ goal_id: z.string().min(1) }).strict();

const parameters: Schema = {
  type: Type.OBJECT,
  description:
    'Read a past (paused/completed) goal in depth — its workbook narrative and recent sessions. ' +
    'Use ONLY when the user explicitly references an old goal and you need detail beyond the ' +
    '[OTHER_GOALS] summary. Read-only.',
  properties: { goal_id: { type: Type.STRING, description: 'The goal id from [OTHER_GOALS].' } },
  required: ['goal_id'],
};

export const readPastGoalTool: ToolDef = {
  name: 'read_past_goal',
  description: "Read a past goal's workbook + recent sessions on demand (when the user references it).",
  parameters,
  async execute(input, ctx) {
    const { goal_id } = Input.parse(input);
    const goal = await getGoalById(ctx.userId, goal_id);
    if (!goal) throw new Error('goal not found');
    const [wb, sessions] = await Promise.all([readGoalWorkbook(goal_id), listRecentSessions(goal_id, 5)]);
    return {
      name: goal.name,
      workbook_markdown: wb?.markdown ?? '',
      recent_sessions: sessions.map((s) => ({ date: s.plannedDate, title: (s.planned as { title?: string }).title ?? '' })),
    };
  },
};
```

- [ ] **Step 3: Register** in `tools/index.ts` + advertise in `system.en.md` (one line). **Step 4: Run → pass** + tsc + full suite. **Step 5: Commit**

```bash
git add src/server/agent/tools/read-past-goal.ts src/server/agent/tools/index.ts src/server/agent/prompts/system.en.md tests/server/agent/tools/read-past-goal.test.ts
git commit -m "agent: read_past_goal tool (on-demand deep recall of a past goal)"
```

### Task 5.4: e2e — cross-goal context surfaces with multiple goals

**Files:**
- Modify: `e2e/multi-goal.spec.ts`

- [ ] **Step 1: Add a spec** — seed an active goal + two paused goals (with `profileNotes` for the dossier), then send a chat message and assert the mock reply renders (the mock won't echo `[OTHER_GOALS]`, so this is a smoke test that multi-goal context doesn't break chat). For a deterministic context assertion, add a tiny dev route `GET /api/dev/preamble` (dev-gated) that returns `buildInitialMessages` text for the user, and assert it contains `[OTHER_GOALS]` and both paused-goal names. (Create that dev route in this task; dev-gated like the others.)
- [ ] **Step 2: Run** → PASS. **Step 3: Commit**

```bash
git add e2e/multi-goal.spec.ts src/app/api/dev/preamble/route.ts
git commit -m "test: e2e asserts [OTHER_GOALS] appears in the agent preamble"
```

---

# Phase 6 — Final validation + docs

### Task 6.1: Full gate + spec self-check

- [ ] **Step 1:** `pnpm exec tsc --noEmit` → PASS.
- [ ] **Step 2:** `pnpm lint` → PASS.
- [ ] **Step 3:** `pnpm exec vitest run` → all PASS.
- [ ] **Step 4:** `pnpm test:e2e` → all PASS. (First run may flake on cold compile; rerun once per the documented gotcha.)
- [ ] **Step 5:** `pnpm build` → succeeds (production sanity).
- [ ] **Step 6: Spec coverage pass.** Walk the spec §3–§11; confirm each maps to a task. Update `docs/superpowers/specs/2026-06-19-multi-goal-design.md` §13 open items that got decided (selected-goal storage = `user_state`; `OTHER_GOALS_LIMIT = 5`). Note in `docs/superpowers/plans/00-roadmap.md` if appropriate.
- [ ] **Step 7: Update CLAUDE.md** "Gotchas"/architecture if the selected-goal vs active-goal distinction warrants a line (it does: view paths use `getSelectedGoal`, lifecycle paths use `getActiveGoal`).
- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "docs: record multi-goal decisions (user_state pointer, selected-vs-active)"
```

---

## Self-Review (author checklist — completed during planning)

**Spec coverage:** §3 lifecycle → Tasks 1.1, 2.3, 4.1; §4 selected pointer → 1.1, 1.2, 1.3; §5 draft → 2.2, 2.3, 2.4; §6 tools/actions → 2.1, 2.3, 3.1, 4.1, 5.3; §7 knowledge → 5.1, 5.2, 5.3; §8 schema → 1.1; §9 context → 1.3, 5.1; §10 UI/resume → 3.2, 3.3; §11 migration/back-compat → 1.1 (backfill) + Phase-1 no-op proof (1.4); §12 testing → woven + 1.4/2.5/3.4/5.4/6.1.

**Placeholder scan:** the two intentionally-light spots are Task 3.3 Step 3 (resume-banner polish, explicitly optional) and component primitive choice in 3.2 Step 3 (resolved by checking `src/components/ui/` for `dropdown-menu`). No "TODO/TBD" in implementation code.

**Type consistency:** `getSelectedGoal`/`getGoalById`/`listUserGoals`/`listOtherGoals`/`setSelectedGoalId`/`touchGoalActivity`/`getDraftGoal` (queries), `switchToGoal`/`setSelectedGoal`/`startNewGoalDraft`/`abandonDraft` (state), `switchGoalAction`/`newGoalAction` (actions), `completeGoalTool`/`readPastGoalTool` (tools), `userState.selectedGoalId`, `goals.lastActivityAt` — names are used identically across tasks.
