# Global Slug-Keyed Exercise→Video Index Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the per-user `exercises` table with a global slug-keyed `exercise_videos` table so researched technique videos are shared across users, with LLM-authored slugs, a deterministic slugify fallback, and admin-gated verification.

**Architecture:** A pure slugify util is the single keying function everywhere. The new table coexists with the old one through Tasks 2–6 (every commit compiles and passes tests); Task 7 drops the old table and dead code. Research/reconciler/trigger swap keys from `(user_id, name)` to `slug`; the verify route gains an `ADMIN_EMAILS` gate.

**Tech Stack:** Next.js 16 App Router, Drizzle ORM + Postgres 16, Zod, Vitest 4 (all mocked, no DB), Playwright e2e.

**Spec:** `docs/superpowers/specs/2026-06-11-global-exercise-video-index-design.md` — read it first.

**Project conventions that apply to every task:** imports via `@/`; no real LLM/DB in tests (mock `@/server/db/client` and `@/server/llm/gemini` at module boundary); commits in imperative mood with scoped prefix; comments only for non-obvious *why*; English identifiers, Polish user-visible strings only in `messages/pl.json`.

**Verification commands (every task):**

```bash
pnpm test            # all unit tests
pnpm exec tsc --noEmit
pnpm lint
```

---

## File map

| File | Change |
|---|---|
| `src/server/exercises/slug.ts` | NEW — `slugifyExercise`, `effectiveSlug` |
| `src/server/agent/shapes.ts` | `exercise_slug` on `PlannedExerciseSchema` |
| `src/server/db/schema.ts` | add `exerciseVideos` table (Task 2); drop `exercises` (Task 7) |
| `drizzle/00XX_*.sql` | create+copy migration (Task 2); drop migration (Task 7) |
| `src/server/exercises/store.ts` | add global slug-keyed functions (Task 2); delete per-user ones (Task 7) |
| `src/server/jobs/enqueue.ts` | `enqueueExerciseResearch({ userId, slug })` |
| `src/server/jobs/runner.ts` | slug payload + legacy `exerciseName` back-compat |
| `src/server/exercises/research.ts` | keyed by slug, search input = `namePl` |
| `src/server/exercises/trigger.ts` | slug derivation + global pending insert |
| `src/server/exercises/reconcile.ts` | sweep global table, attribute to `createdBy` |
| `src/server/admin.ts` | NEW — `isAdminEmail` |
| `src/app/api/exercises/[id]/verify/route.ts` | admin gate, global verify |
| `src/server/auth-gate.ts` | `requireOnboarded` also returns `email` |
| `src/app/(app)/today/page.tsx` | slug-keyed resolution + `isAdmin` |
| `src/ui/today/{TodayClient,TodayList}.tsx` | `isAdmin` plumb; verify button gated |
| `src/server/agent/tools/exercises.ts` | global lookup, optional `exercise_slug` input |
| `src/app/api/dev/seed-plan-item/route.ts` | seed `exercise_videos` row |
| `src/server/agent/prompts/system.en.md` | slug-authoring instruction |
| `.env.example` | `ADMIN_EMAILS=` |
| `e2e/walkthrough.spec.ts` | admin login for verify; non-admin no-button assertion |

---

### Task 1: Slug util + `exercise_slug` in the planned schema

**Files:**
- Create: `src/server/exercises/slug.ts`
- Modify: `src/server/agent/shapes.ts` (PlannedExerciseSchema, ~line 83)
- Test: `tests/server/exercises/slug.test.ts`
- Test (modify): `tests/server/agent/shapes.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
// tests/server/exercises/slug.test.ts
import { describe, it, expect } from 'vitest';
import { slugifyExercise, effectiveSlug } from '@/server/exercises/slug';

describe('slugifyExercise', () => {
  // Fixture outputs mirror the SQL expression used in the data migration
  // (drizzle/00XX create+copy):
  //   trim(both '-' from regexp_replace(translate(name,'ąćęłńóśźż','acelnoszz'),'[^a-z0-9]+','-','g'))
  // If you change the TS function, recompute these by hand against that SQL.
  it.each([
    ['podciąganie', 'podciaganie'],
    ['podciąganie  nachwytem', 'podciaganie-nachwytem'],
    ['wykrok z żółtą gumą (split squat)', 'wykrok-z-zolta-guma-split-squat'],
    ['ćwiczenie: ściana / źrebak', 'cwiczenie-sciana-zrebak'],
    ['  Pull-Up  ', 'pull-up'],
    ['pull-up-overhand', 'pull-up-overhand'], // idempotent on clean slugs
    ['---', ''],
    ['💪', ''],
  ])('%s → %s', (input, expected) => {
    expect(slugifyExercise(input)).toBe(expected);
  });

  it('caps at 100 chars without a trailing dash', () => {
    const long = 'a'.repeat(99) + ' bcd';
    const out = slugifyExercise(long);
    expect(out.length).toBeLessThanOrEqual(100);
    expect(out.endsWith('-')).toBe(false);
  });

  it('is idempotent', () => {
    const once = slugifyExercise('Wykrok z żółtą gumą');
    expect(slugifyExercise(once)).toBe(once);
  });
});

describe('effectiveSlug', () => {
  it('prefers the authored slug', () => {
    expect(effectiveSlug('pull-up-overhand', 'podciąganie nachwytem')).toBe('pull-up-overhand');
  });
  it('repairs a malformed authored slug', () => {
    expect(effectiveSlug('Pull Up Overhand', 'podciąganie')).toBe('pull-up-overhand');
  });
  it('falls back to the name when slug is missing or slugifies to empty', () => {
    expect(effectiveSlug(undefined, 'podciąganie')).toBe('podciaganie');
    expect(effectiveSlug('💪', 'podciąganie')).toBe('podciaganie');
  });
  it('returns empty only when both inputs slugify to empty', () => {
    expect(effectiveSlug(undefined, '💪')).toBe('');
  });
});
```

Add to `tests/server/agent/shapes.test.ts` (inside the existing planned-payload describe; follow the file's existing fixture style):

```ts
it('accepts an optional exercise_slug on planned exercises', () => {
  const ex = { exercise_name: 'podciąganie', exercise_slug: 'pull-up', target: { sets: 3, reps: 5 } };
  expect(PlannedExerciseSchema.parse(ex).exercise_slug).toBe('pull-up');
  expect(PlannedExerciseSchema.parse({ exercise_name: 'podciąganie', target: { sets: 3 } }).exercise_slug)
    .toBeUndefined();
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm test tests/server/exercises/slug.test.ts`
Expected: FAIL — cannot resolve `@/server/exercises/slug`.

- [ ] **Step 3: Implement**

```ts
// src/server/exercises/slug.ts
const PL_MAP: Record<string, string> = {
  ą: 'a', ć: 'c', ę: 'e', ł: 'l', ń: 'n', ó: 'o', ś: 's', ź: 'z', ż: 'z',
};

// The single keying function for the global exercise_videos table. Mirrored by
// the SQL expression in the create+copy migration — keep the two in sync (the
// fixtures in tests/server/exercises/slug.test.ts pin the parity).
export function slugifyExercise(input: string): string {
  return input
    .trim()
    .toLocaleLowerCase('pl-PL')
    .replace(/[ąćęłńóśźż]/g, (c) => PL_MAP[c] ?? c)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100)
    .replace(/-+$/g, '');
}

// Agent-authored slug wins when it survives slugify; otherwise derive from the
// Polish name. Empty result means "no video for this exercise", never an error.
export function effectiveSlug(exerciseSlug: string | undefined, exerciseName: string): string {
  const authored = exerciseSlug ? slugifyExercise(exerciseSlug) : '';
  return authored || slugifyExercise(exerciseName);
}
```

In `src/server/agent/shapes.ts`, add to `PlannedExerciseSchema` (keep `.strict()`):

```ts
export const PlannedExerciseSchema = z
  .object({
    exercise_name: z.string().min(1).max(300),
    // English kebab-case movement id authored by the agent; optional — the
    // system derives a fallback from exercise_name (src/server/exercises/slug.ts).
    exercise_slug: z.string().max(100).optional(),
    exercise_tag: z.string().optional(),
    target: ExerciseTargetSchema,
  })
  .strict();
```

- [ ] **Step 4: Run tests, tsc, lint** — `pnpm test && pnpm exec tsc --noEmit && pnpm lint`. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/exercises/slug.ts src/server/agent/shapes.ts tests/server/exercises/slug.test.ts tests/server/agent/shapes.test.ts
git commit -m "exercises: slugify util and optional exercise_slug in planned schema"
```

---

### Task 2: `exercise_videos` table, global store functions, create+copy migration

The old `exercises` table and its store functions STAY in this task — consumers switch over in Tasks 3–6, the old table is dropped in Task 7. Every commit must compile.

**Files:**
- Modify: `src/server/db/schema.ts` (after the `exercises` table, ~line 216)
- Modify: `src/server/exercises/store.ts` (append new functions)
- Create: `drizzle/00XX_<generated>.sql` via `pnpm db:generate`, then hand-append copy SQL
- Test: `tests/server/exercises/store.test.ts` (extend)

- [ ] **Step 1: Add the table to `schema.ts`**

```ts
// ---- Global exercise→video index (feedback item 8) ----
// One row per movement slug, shared across ALL users. Slugs are agent-authored
// (English kebab-case) with a deterministic fallback from the Polish name
// (src/server/exercises/slug.ts). Videos are written ONLY by the deterministic
// research job; `verified` is set only by the admin-gated verify route.
export const exerciseVideos = pgTable(
  'exercise_videos',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    slug: text('slug').notNull(),
    // Polish display name; also the YouTube search input. First author wins.
    namePl: text('name_pl').notNull(),
    descriptionPl: text('description_pl'), // reserved; movement-generic only, never user-specific
    videoUrl: text('video_url'),
    videoTitle: text('video_title'),
    videoAuthor: text('video_author'),
    demoStartSec: integer('demo_start_sec').notNull().default(0),
    verified: boolean('verified').notNull().default(false),
    researchStatus: text('research_status').notNull().default('pending'), // 'pending'|'done'|'no_video'|'failed'
    researchAttempts: integer('research_attempts').notNull().default(0),
    // For LLM-cost attribution on reconciler re-research. Deliberately NOT an FK:
    // a deleted user must not cascade into the global library.
    createdBy: text('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('exercise_videos_slug_uq').on(t.slug)],
);
```

- [ ] **Step 2: Generate the migration and append the data copy**

Run: `pnpm db:generate`. Inspect the new `drizzle/00XX_*.sql` — it must contain only `CREATE TABLE "exercise_videos"` + the unique index. Then append (drizzle separates statements with `--> statement-breakpoint`):

```sql
--> statement-breakpoint
INSERT INTO "exercise_videos"
  ("slug","name_pl","description_pl","video_url","video_title","video_author",
   "demo_start_sec","verified","research_status","research_attempts",
   "created_by","created_at","updated_at")
SELECT DISTINCT ON (s.slug)
  s.slug, s.name, s.description_pl, s.video_url, s.video_title, s.video_author,
  s.demo_start_sec, s.verified, s.research_status, s.research_attempts,
  s.user_id, s.created_at, s.updated_at
FROM (
  SELECT trim(both '-' from regexp_replace(translate(e.name, 'ąćęłńóśźż', 'acelnoszz'), '[^a-z0-9]+', '-', 'g')) AS slug,
         e.*
  FROM "exercises" e
) s
WHERE s.slug <> ''
ORDER BY s.slug, s.verified DESC, (s.research_status = 'done') DESC, s.updated_at DESC;
```

Collision policy (two old rows → one slug): verified beats unverified, `done` beats other statuses, newest wins ties. Stored names are already normalized lowercase, so the SQL needs no case folding.

- [ ] **Step 3: Write failing store tests**

Extend `tests/server/exercises/store.test.ts`. Follow the file's existing mocking pattern for `@/server/db/client` (chainable `db` mock); add a describe block:

```ts
import {
  getVideosBySlugs, getVideoBySlug, createPendingVideos, touchPendingVideo,
  markVideoResearchStarted, markVideoResearched, setVideoVerified,
  listStalePendingVideos, failExhaustedPendingVideos,
} from '@/server/exercises/store';

describe('global video store', () => {
  it('getVideosBySlugs dedupes and drops empty slugs, returns [] for no input', async () => { /* assert inArray receives unique non-empty slugs; [] short-circuits without a query */ });
  it('createPendingVideos dedupes by slug (first namePl wins), skips empties, returns inserted slugs', async () => { /* two entries same slug → one value row; returning rows mapped to slugs */ });
  it('createPendingVideos returns [] without querying when all slugs are empty', async () => {});
  it('markVideoResearched(video:null) writes no_video and nulls video fields, leaves descriptionPl untouched when not supplied', async () => {});
  it('markVideoResearched sanitizes the video (off-platform URL → treated as null)', async () => {});
  it('setVideoVerified returns false when no row matched', async () => {});
  it('listStalePendingVideos returns slug + createdBy + attempts', async () => {});
});
```

Write these as real tests with the file's existing mock helpers — every `it` above must assert on the captured query values (the existing tests in this file show how the chainable mock records `.values()`/`.set()`/`.where()` arguments).

- [ ] **Step 4: Implement the store functions**

Append to `src/server/exercises/store.ts` (import `exerciseVideos` from schema):

```ts
// ---- Global slug-keyed video store (replaces the per-user functions above;
// ---- those are deleted once all consumers are switched) ----

export type ExerciseVideoRow = typeof exerciseVideos.$inferSelect;

export async function getVideosBySlugs(slugs: string[]): Promise<ExerciseVideoRow[]> {
  const unique = [...new Set(slugs)].filter((s) => s.length > 0);
  if (unique.length === 0) return [];
  return db.select().from(exerciseVideos).where(inArray(exerciseVideos.slug, unique));
}

export async function getVideoBySlug(slug: string): Promise<ExerciseVideoRow | null> {
  if (!slug) return null;
  const rows = await db.select().from(exerciseVideos).where(eq(exerciseVideos.slug, slug)).limit(1);
  return rows[0] ?? null;
}

// Insert pending rows for slugs that don't exist yet; returns the slugs actually
// inserted (conflicts skipped — an existing row means the research cost was
// already paid, possibly by another user: the cache hit this design exists for).
export async function createPendingVideos(
  entries: Array<{ slug: string; namePl: string }>,
  createdBy: string,
): Promise<string[]> {
  const bySlug = new Map<string, string>();
  for (const e of entries) {
    if (e.slug.length === 0) continue;
    if (!bySlug.has(e.slug)) bySlug.set(e.slug, e.namePl);
  }
  if (bySlug.size === 0) return [];
  const inserted = await db
    .insert(exerciseVideos)
    .values([...bySlug].map(([slug, namePl]) => ({ slug, namePl, createdBy })))
    .onConflictDoNothing()
    .returning({ slug: exerciseVideos.slug });
  return inserted.map((r) => r.slug);
}

export async function touchPendingVideo(slug: string): Promise<void> {
  await db.update(exerciseVideos).set({ updatedAt: new Date() }).where(eq(exerciseVideos.slug, slug));
}

export async function markVideoResearchStarted(slug: string): Promise<void> {
  await db
    .update(exerciseVideos)
    .set({ researchAttempts: sql`${exerciseVideos.researchAttempts} + 1`, updatedAt: new Date() })
    .where(eq(exerciseVideos.slug, slug));
}

export async function markVideoResearched(args: {
  slug: string;
  video: ExerciseVideo | null;
  descriptionPl?: string;
}): Promise<void> {
  const video = args.video ? sanitizeVideo(args.video) : null;
  await db
    .update(exerciseVideos)
    .set({
      researchStatus: video ? 'done' : 'no_video',
      videoUrl: video?.url ?? null,
      videoTitle: video?.title ?? null,
      videoAuthor: video?.author ?? null,
      demoStartSec: video?.demoStartSec ?? 0,
      // Only touch descriptionPl when supplied — a re-research without one must
      // not clobber an existing description to null. Descriptions, when they
      // exist, are movement-generic: this row is shared across all users.
      ...(args.descriptionPl !== undefined ? { descriptionPl: args.descriptionPl } : {}),
      verified: false,
      updatedAt: new Date(),
    })
    .where(eq(exerciseVideos.slug, args.slug));
}

export async function setVideoVerified(id: string): Promise<boolean> {
  const rows = await db
    .update(exerciseVideos)
    .set({ verified: true, updatedAt: new Date() })
    .where(eq(exerciseVideos.id, id))
    .returning({ id: exerciseVideos.id });
  return rows.length > 0;
}

export async function listStalePendingVideos(
  maxAgeMs: number,
): Promise<Array<{ slug: string; createdBy: string | null; researchAttempts: number }>> {
  const cutoff = new Date(Date.now() - maxAgeMs);
  return db
    .select({
      slug: exerciseVideos.slug,
      createdBy: exerciseVideos.createdBy,
      researchAttempts: exerciseVideos.researchAttempts,
    })
    .from(exerciseVideos)
    .where(
      and(
        eq(exerciseVideos.researchStatus, 'pending'),
        lt(exerciseVideos.updatedAt, cutoff),
        lt(exerciseVideos.researchAttempts, MAX_RESEARCH_ATTEMPTS),
      ),
    );
}

export async function failExhaustedPendingVideos(maxAgeMs: number): Promise<number> {
  const cutoff = new Date(Date.now() - maxAgeMs);
  const rows = await db
    .update(exerciseVideos)
    .set({ researchStatus: 'failed', updatedAt: new Date() })
    .where(
      and(
        eq(exerciseVideos.researchStatus, 'pending'),
        lt(exerciseVideos.updatedAt, cutoff),
        gte(exerciseVideos.researchAttempts, MAX_RESEARCH_ATTEMPTS),
      ),
    )
    .returning({ id: exerciseVideos.id });
  return rows.length;
}
```

- [ ] **Step 5: Run tests, tsc, lint.** Expected: PASS (old store tests untouched and still green).

- [ ] **Step 6: Apply the migration against the dev stack and sanity-check**

```bash
DATABASE_URL=postgres://app:dev@localhost:15432/fitness pnpm db:migrate
docker compose -f compose.dev.yml exec -T db psql -U app -d fitness -c \
  "SELECT slug, name_pl, research_status, verified FROM exercise_videos ORDER BY slug;"
```

Expected: every old `exercises` row appears once per derived slug; diacritics transliterated. (If the dev stack isn't running: `pnpm dev:up` first.)

- [ ] **Step 7: Commit**

```bash
git add src/server/db/schema.ts src/server/exercises/store.ts drizzle/ tests/server/exercises/store.test.ts
git commit -m "db: global exercise_videos table with slug-keyed store and copy migration"
```

---

### Task 3: Pipeline key-swap — enqueue, runner, research, trigger, reconciler

**Files:**
- Modify: `src/server/jobs/enqueue.ts` (~line 31), `src/server/jobs/runner.ts` (~line 50), `src/server/exercises/research.ts` (~line 192), `src/server/exercises/trigger.ts`, `src/server/exercises/reconcile.ts`
- Test: `tests/server/exercises/{trigger,research,reconcile}.test.ts`, `tests/server/jobs/runner.test.ts` (update existing)

- [ ] **Step 1: Update the tests first** (they pin the new contracts; run → expect failures):

  - `trigger.test.ts`: trigger computes `effectiveSlug(exercise_slug ?? name)` per exercise, passes `{slug, namePl: normalizeExerciseName(name)}` entries + userId to `createPendingVideos`, enqueues `{userId, slug}` only for inserted slugs; rest/close_day still skipped; a thrown store error is logged, never thrown.
  - `research.test.ts`: `researchExercise({userId, slug})` loads the row via `getVideoBySlug`, skips when status ≠ 'pending' or row missing, searches with `row.namePl`, writes via `markVideoResearched({slug, ...})`.
  - `reconcile.test.ts`: sweep uses `listStalePendingVideos`/`failExhaustedPendingVideos`/`touchPendingVideo`; re-enqueues `{userId: row.createdBy, slug}`; rows with `createdBy: null` are skipped with a warn log (no enqueue, no touch).
  - `runner.test.ts`: payload `{slug}` dispatches `researchExercise({userId, slug})`; legacy payload `{exerciseName: 'podciąganie'}` dispatches with `slug: 'podciaganie'`; missing both → job fails.

- [ ] **Step 2: Implement.** Key code:

`enqueue.ts`:

```ts
export async function enqueueExerciseResearch(args: {
  userId: string;
  slug: string;
}): Promise<string> {
  return enqueueJob({
    userId: args.userId,
    goalId: null,
    type: 'exercise_research',
    payload: { slug: args.slug },
  });
}
```

`runner.ts` (exercise_research branch):

```ts
} else if (job.type === 'exercise_research') {
  // Legacy payloads ({exerciseName}) may still sit in the queue from before the
  // global-index deploy; map them through the same slugify the migration used.
  const payload = job.payload as { slug?: string; exerciseName?: string };
  const slug = payload?.slug ?? (payload?.exerciseName ? slugifyExercise(payload.exerciseName) : '');
  if (!slug) throw new Error('exercise_research job missing slug');
  const result = await researchExercise({ userId: job.userId, slug });
  await appendJobEvent(job.id, 'final', {
    type: 'final',
    text: `exercise_research ${slug}: ${result.status}`,
  });
  await markJobDone(job.id);
}
```

`research.ts` — signature and prologue (body of the search loop is unchanged except `exerciseName` becomes the loaded `namePl` and log contexts carry `{ slug }` instead of `{ userId, exerciseName }`; `userId` remains a parameter used only for `recordLlmCall` attribution inside `generateOnceText`):

```ts
export async function researchExercise(args: {
  userId: string;
  slug: string;
}): Promise<{ status: 'done' | 'no_video' | 'skipped'; videoUrl?: string }> {
  const { userId, slug } = args;
  // Status guard unchanged in spirit: only 'pending' rows are (re)searched, so a
  // duplicate job can't reset verified=false or downgrade 'done' to 'no_video'.
  const row = await getVideoBySlug(slug);
  if (!row || row.researchStatus !== 'pending') {
    log.info({ slug, status: row?.researchStatus ?? 'missing' }, 'exercise research skipped (not pending)');
    return { status: 'skipped' };
  }
  const exerciseName = row.namePl; // YouTube search input
  await markVideoResearchStarted(slug);
  // ... existing search → oEmbed → watch-gate → confirm pipeline, unchanged ...
  // final writes:
  //   no candidate: await markVideoResearched({ slug, video: null });
  //   accepted:     await markVideoResearched({ slug, video });
}
```

`trigger.ts`:

```ts
import { createPendingVideos, normalizeExerciseName } from '@/server/exercises/store';
import { effectiveSlug } from '@/server/exercises/slug';
import { enqueueExerciseResearch } from '@/server/jobs/enqueue';
import { log } from '@/server/log';
import type { PlannedPayload } from '@/server/agent/shapes';

const NON_EXERCISE_TYPES = new Set(['rest', 'close_day']);

export async function triggerExerciseResearch(
  userId: string,
  planned: PlannedPayload,
  itemType: string,
): Promise<void> {
  if (NON_EXERCISE_TYPES.has(itemType)) return;
  try {
    const entries = planned.blocks.flatMap((b) =>
      b.exercises.map((e) => ({
        slug: effectiveSlug(e.exercise_slug, e.exercise_name),
        namePl: normalizeExerciseName(e.exercise_name),
      })),
    );
    const inserted = await createPendingVideos(entries, userId);
    await Promise.all(inserted.map((slug) => enqueueExerciseResearch({ userId, slug })));
  } catch (err) {
    log.error({ err, userId }, 'exercise research trigger failed');
  }
}
```

`reconcile.ts`:

```ts
import {
  listStalePendingVideos,
  failExhaustedPendingVideos,
  touchPendingVideo,
} from '@/server/exercises/store';
import { enqueueExerciseResearch } from '@/server/jobs/enqueue';
import { log } from '@/server/log';

const STALE_MS = 5 * 60_000;

export async function reconcileExerciseResearch(): Promise<number> {
  const exhausted = await failExhaustedPendingVideos(STALE_MS);
  if (exhausted > 0) log.warn({ exhausted }, 'exercise research attempts exhausted');
  const stale = await listStalePendingVideos(STALE_MS);
  let requeued = 0;
  await Promise.all(
    stale.map(async (row) => {
      if (!row.createdBy) {
        // Creator deleted; nobody to attribute LLM cost to. Rare enough to just skip.
        log.warn({ slug: row.slug }, 'stale pending video has no createdBy; skipping re-enqueue');
        return;
      }
      // Touch only AFTER enqueue, so a failed enqueue leaves the row eligible next sweep.
      await enqueueExerciseResearch({ userId: row.createdBy, slug: row.slug });
      await touchPendingVideo(row.slug);
      requeued += 1;
    }),
  );
  if (requeued > 0) log.info({ requeued }, 'exercise research reconciled');
  return requeued;
}
```

- [ ] **Step 3: Run tests, tsc, lint.** Expected: PASS. (tsc will surface any consumer of the old research/enqueue signatures you missed — there must be none besides files in this task.)

- [ ] **Step 4: Commit**

```bash
git add src/server/jobs/enqueue.ts src/server/jobs/runner.ts src/server/exercises/{research,trigger,reconcile}.ts tests/server/exercises/ tests/server/jobs/runner.test.ts
git commit -m "exercises: key research pipeline by global slug with legacy payload back-compat"
```

---

### Task 4: Admin helper + verify-route gating

**Files:**
- Create: `src/server/admin.ts`
- Modify: `src/app/api/exercises/[id]/verify/route.ts`
- Modify: `.env.example` (append `ADMIN_EMAILS=` next to the auth vars)
- Test: `tests/server/admin.test.ts` (new), verify-route cases (new file `tests/app/api/exercise-verify.test.ts`)

- [ ] **Step 1: Failing tests**

```ts
// tests/server/admin.test.ts
import { describe, it, expect, afterEach } from 'vitest';
import { isAdminEmail } from '@/server/admin';

const ORIG = process.env.ADMIN_EMAILS;
afterEach(() => { process.env.ADMIN_EMAILS = ORIG; });

describe('isAdminEmail', () => {
  it('matches case-insensitively and trims entries', () => {
    process.env.ADMIN_EMAILS = ' A@b.c , d@e.f ';
    expect(isAdminEmail('a@B.C')).toBe(true);
    expect(isAdminEmail('d@e.f')).toBe(true);
    expect(isAdminEmail('x@y.z')).toBe(false);
  });
  it('nobody is admin when unset or empty', () => {
    delete process.env.ADMIN_EMAILS;
    expect(isAdminEmail('a@b.c')).toBe(false);
    process.env.ADMIN_EMAILS = '';
    expect(isAdminEmail('a@b.c')).toBe(false);
  });
  it('rejects null/undefined email', () => {
    process.env.ADMIN_EMAILS = 'a@b.c';
    expect(isAdminEmail(null)).toBe(false);
    expect(isAdminEmail(undefined)).toBe(false);
  });
});
```

```ts
// tests/app/api/exercise-verify.test.ts — mock @/server/auth (session with/without
// admin email), @/server/exercises/store (setVideoVerified), then import the route.
// Cases: 401 no session; 403 session but non-admin email; 400 non-uuid id;
// 404 setVideoVerified→false; 200 {ok:true} admin + matched row (assert
// setVideoVerified called with the id ONLY — no userId scoping).
```

Write these as real tests following the route-test pattern in `tests/app/api/photos-routes.test.ts` (vi.mock at top, `await POST(req, { params: Promise.resolve({ id }) })`).

- [ ] **Step 2: Implement**

```ts
// src/server/admin.ts
// ADMIN_EMAILS: comma-separated allowlist. Read per call (not module load) so
// tests and env reloads behave; the list is tiny.
export function isAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  const list = (process.env.ADMIN_EMAILS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return list.includes(email.toLowerCase());
}
```

```ts
// src/app/api/exercises/[id]/verify/route.ts
import { z } from 'zod';
import { auth } from '@/server/auth';
import { isAdminEmail } from '@/server/admin';
import { setVideoVerified } from '@/server/exercises/store';

export const runtime = 'nodejs';

// Verification marks a GLOBAL row as human-checked, so it is admin-only.
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user?.id) return new Response('Unauthorized', { status: 401 });
  if (!isAdminEmail(session.user.email)) return new Response('Forbidden', { status: 403 });
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return new Response('Bad request', { status: 400 });
  const ok = await setVideoVerified(id);
  if (!ok) return new Response('Not found', { status: 404 });
  return Response.json({ ok: true });
}
```

`.env.example` — append under the auth section:

```bash
# Comma-separated emails allowed to verify exercise videos (global admin action)
ADMIN_EMAILS=
```

(`.gitignore` swallows `.env.example` — stage with `git add -f .env.example`.)

- [ ] **Step 3: Run tests, tsc, lint.** Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add -f .env.example
git add src/server/admin.ts src/app/api/exercises/ tests/server/admin.test.ts tests/app/api/exercise-verify.test.ts
git commit -m "exercises: gate video verification behind ADMIN_EMAILS allowlist"
```

---

### Task 5: Resolution — today page, isAdmin plumbing, lookup tool, seed route

**Files:**
- Modify: `src/server/auth-gate.ts`, `src/app/(app)/today/page.tsx`, `src/ui/today/TodayClient.tsx`, `src/ui/today/TodayList.tsx`, `src/server/agent/tools/exercises.ts`, `src/app/api/dev/seed-plan-item/route.ts`
- Test: `tests/server/agent/tools/exercises.test.ts` (update), `tests/ui/today/TodayList.test.tsx` (extend)

- [ ] **Step 1: Failing tests**

  - `tools/exercises.test.ts`: lookup with `{exercise_name: 'Podciąganie  nachwytem'}` calls `getVideoBySlug('podciaganie-nachwytem')`; with `{exercise_name: 'podciąganie', exercise_slug: 'pull-up'}` calls `getVideoBySlug('pull-up')`; found row returns `{found:true, slug, name_pl, video_url, ...}`; missing row returns the `found:false` note.
  - `TodayList.test.tsx`: with `isAdmin` false/undefined the "Potwierdź" button is absent even for an unverified video; with `isAdmin: true` it renders (reuse the existing video-fixture setup in that file).

- [ ] **Step 2: Implement**

`auth-gate.ts` — return the email so pages can compute admin without a second `auth()` call:

```ts
export async function requireOnboarded(): Promise<{
  userId: string;
  activeGoalId: string;
  email: string | null;
}> {
  const { userId, session } = await requireSession();
  const [profile, active] = await Promise.all([readUserProfile(userId), getActiveGoal(userId)]);
  const profileEmpty = !profile?.data || Object.keys(profile.data as object).length === 0;
  if (profileEmpty || !active) {
    redirect('/chat');
  }
  return { userId, activeGoalId: active.id, email: session.user?.email ?? null };
}
```

`today/page.tsx` — replace the name-keyed lookup block (lines 38–58) and pass `isAdmin`:

```ts
import { normalizeExerciseName, getVideosBySlugs } from '@/server/exercises/store';
import { effectiveSlug } from '@/server/exercises/slug';
import { isAdminEmail } from '@/server/admin';
// ...
const { userId, activeGoalId, email } = await requireOnboarded();
// ...
// Resolve videos via the GLOBAL slug index. The client-facing record stays keyed
// by RAW exercise_name so the UI does a dumb lookup.
const refs = items.flatMap((it) =>
  it.planned.blocks.flatMap((b) =>
    b.exercises.map((e) => ({
      name: e.exercise_name,
      slug: effectiveSlug(e.exercise_slug, e.exercise_name),
    })),
  ),
);
const videoRows = await getVideosBySlugs(refs.map((r) => r.slug));
const bySlug = new Map(videoRows.map((r) => [r.slug, r]));
const videos: Record<string, ExerciseVideoInfo> = {};
for (const ref of refs) {
  if (videos[ref.name]) continue;
  const row = bySlug.get(ref.slug);
  if (row && row.researchStatus === 'done' && row.videoUrl) {
    videos[ref.name] = {
      id: row.id,
      url: row.videoUrl,
      demoStartSec: row.demoStartSec,
      verified: row.verified,
    };
  }
}
// ...
<TodayClient items={items} videos={videos} today={todayIso} isAdmin={isAdminEmail(email)} />
```

(`userId` is no longer needed for video lookup; it remains used elsewhere in the page. Drop the now-unused `getExercisesByNames` import; keep `normalizeExerciseName` only if still referenced.)

`TodayClient.tsx`: accept `isAdmin?: boolean` and forward to `TodayList`.

`TodayList.tsx`: accept `isAdmin?: boolean`; where the verify handler is passed down (line ~128), gate it:

```ts
onVerifyVideo={isAdmin ? verifyVideo : undefined}
```

(`SessionLogger` already renders the button only when `onVerifyVideo` is provided — no change there.)

`tools/exercises.ts`:

```ts
import { Type } from '@google/genai';
import { z } from 'zod';
import { getVideoBySlug } from '@/server/exercises/store';
import { effectiveSlug } from '@/server/exercises/slug';
import type { ToolDef } from '@/server/agent/types';

const InputSchema = z
  .object({
    exercise_name: z.string().min(1).max(300),
    exercise_slug: z.string().max(100).optional(),
  })
  .strict();

// Read-only by design: the agent can consult the library but can never write to it.
// The library is GLOBAL (shared across users), keyed by movement slug.
export const exerciseLookupTool: ToolDef = {
  name: 'exercise_lookup',
  description:
    'Look up an exercise in the global exercise library: technique-video URL (with demo timestamp), verification state, research status. Read-only; entries are researched automatically when exercises enter any plan. Pass the exercise_slug from the plan when you have it.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      exercise_name: { type: Type.STRING, description: 'Exercise name as it appears in the plan.' },
      exercise_slug: { type: Type.STRING, description: 'Movement slug from the plan payload, if known.' },
    },
    required: ['exercise_name'],
  },
  async execute(input) {
    const parsed = InputSchema.parse(input);
    const row = await getVideoBySlug(effectiveSlug(parsed.exercise_slug, parsed.exercise_name));
    if (!row) {
      return {
        found: false,
        note: 'No entry. Entries are created automatically when an exercise enters the plan; if this exercise is in the plan, research may still be running.',
      };
    }
    return {
      found: true,
      slug: row.slug,
      name_pl: row.namePl,
      description_pl: row.descriptionPl,
      video_url: row.videoUrl,
      video_title: row.videoTitle,
      demo_start_sec: row.demoStartSec,
      verified: row.verified,
      research_status: row.researchStatus,
    };
  },
};
```

(The tool's `execute(input, ctx)` signature: `ctx` is now unused — drop the parameter or underscore it per lint rules.)

`seed-plan-item/route.ts` — replace the `withVideo` upsert (the seeded exercise stays `podciąganie`; its derived slug is `podciaganie`):

```ts
import { exerciseVideos, planItems } from '@/server/db/schema';
// ...
if (body?.withVideo) {
  await db
    .insert(exerciseVideos)
    .values({
      slug: 'podciaganie',
      namePl: 'podciąganie',
      videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      videoTitle: 'Mock technique video',
      videoAuthor: 'Mock channel',
      demoStartSec: 42,
      verified: false,
      researchStatus: 'done',
    })
    .onConflictDoUpdate({
      target: [exerciseVideos.slug],
      set: {
        videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        demoStartSec: 42,
        researchStatus: 'done',
        verified: false, // e2e asserts the unverified badge; reset between runs
      },
    });
}
```

- [ ] **Step 3: Run tests, tsc, lint.** Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/server/auth-gate.ts "src/app/(app)/today/page.tsx" src/ui/today/TodayClient.tsx src/ui/today/TodayList.tsx src/server/agent/tools/exercises.ts src/app/api/dev/seed-plan-item/route.ts tests/
git commit -m "today: resolve videos via global slug index; admin-gate the verify button"
```

---

### Task 6: System-prompt slug authoring

**Files:**
- Modify: `src/server/agent/prompts/system.en.md`

No unit test — prompt text. Keep the existing tone/format of the file.

- [ ] **Step 1: Edit the plan-tools section** (near the `add_plan_item`/`update_plan_item` bullets, ~line 137):

```markdown
- Every planned exercise must carry an `exercise_slug`: a short English kebab-case
  identifier for the MOVEMENT (`pull-up-overhand`, `pike-push-up`, `dead-hang`).
  Reuse the exact same slug for the same movement across days, weeks, and plan
  rewrites — the slug keys a global technique-video library, and a new slug means
  a redundant research run. A variation that changes the movement gets its own slug
  (`pull-up-l-sit`); changing reps/tempo/load/sets does NOT change the slug.
```

And update the `exercise_lookup` bullet (~line 55) to mention passing the slug:

```markdown
- You may call `exercise_lookup(exercise_name, exercise_slug?)` to see if there is a
  curated technique video for the exercise — pass the plan's `exercise_slug` when you
  have it. If `research_status` is `done` and a `video_url` exists, you may
```

(keep the rest of that bullet's existing text).

- [ ] **Step 2: Run tests + lint** (prompt is loaded by context tests; expect no failures).

- [ ] **Step 3: Commit**

```bash
git add src/server/agent/prompts/system.en.md
git commit -m "agent: instruct slug authoring for planned exercises"
```

---

### Task 7: Cleanup — drop the per-user table and dead code

Pre-condition: Tasks 2–6 merged; nothing imports the per-user functions anymore.

**Files:**
- Modify: `src/server/exercises/store.ts` (delete per-user functions), `src/server/db/schema.ts` (delete `exercises` table)
- Create: `drizzle/00XX_<generated>.sql` via `pnpm db:generate` (drop table)
- Test: `tests/server/exercises/store.test.ts` (delete per-user describe blocks)

- [ ] **Step 1: Verify nothing references the old API**

```bash
grep -rn "getExercisesByNames\|createPendingExercises\|touchPendingExercise\|getExerciseStatus\|markResearchStarted\|markResearched\|setExerciseVerified\|listStalePendingExercises\|failExhaustedPendingExercises\|from(exercises)\|schema'.*exercises" src/
```

Expected: only definitions in `store.ts`/`schema.ts` (and the new `markVideoResearch*` names, which are different). If a consumer shows up, STOP — a previous task missed it; fix there first.

- [ ] **Step 2: Delete** the per-user functions from `store.ts` (`getExercisesByNames`, `createPendingExercises`, `touchPendingExercise`, `getExerciseStatus`, `markResearchStarted`, `markResearched`, `setExerciseVerified`, `listStalePendingExercises`, `failExhaustedPendingExercises`, `ExerciseRow`). KEEP `normalizeExerciseName`, `sanitizeVideo`, `ExerciseVideo`, `MAX_RESEARCH_ATTEMPTS`, and all `*Video*` functions. Delete the `exercises` table block from `schema.ts` (lines ~187–216) and its `exercises` import in `seed-plan-item` if any remains. Delete the per-user describe blocks from `tests/server/exercises/store.test.ts`.

- [ ] **Step 3: Generate the drop migration**

Run: `pnpm db:generate`. Inspect: the new SQL must be exactly `DROP TABLE "exercises";` (drizzle may add a CASCADE — fine, nothing references it).

- [ ] **Step 4: Run tests, tsc, lint; apply migration**

```bash
pnpm test && pnpm exec tsc --noEmit && pnpm lint
DATABASE_URL=postgres://app:dev@localhost:15432/fitness pnpm db:migrate
```

- [ ] **Step 5: Commit**

```bash
git add src/server/exercises/store.ts src/server/db/schema.ts drizzle/ tests/server/exercises/store.test.ts
git commit -m "db: drop per-user exercises table now that the global index owns videos"
```

---

### Task 8: E2e — admin verify path + non-admin gating

**Files:**
- Modify: `e2e/walkthrough.spec.ts` (the `today: technique video...` test, ~line 352)
- Manual env: add `ADMIN_EMAILS=<author's email>,pw-admin@example.test` to `.env.local`, then recreate the app container (`docker compose -f compose.dev.yml up -d app` — restart does NOT re-read env_file). Also flip `LLM_MOCK=true` for the run and back to `false` after.

- [ ] **Step 1: Add an explicit-email login helper** next to `devLogin`:

```ts
// Admin e2e path: a FIXED email listed in ADMIN_EMAILS (.env.local). Reused across
// runs — unlike devLogin's unique emails — so this test must not depend on a fresh
// chat history.
async function devLoginAs(page: Page, email: string): Promise<void> {
  await page.goto(`/api/dev/login?email=${encodeURIComponent(email)}`);
  await expect(page).toHaveURL(/\/chat$/);
}
```

- [ ] **Step 2: Split the video test into two**

Test A — non-admin sees the badge but no button (replaces the verify-click tail of the existing test):

```ts
test('today: technique video renders for a non-admin without the verify button', async ({ page }) => {
  await devLogin(page, 'exvideo');
  // ...existing onboarding + seed-plan-item {withVideo:true} steps unchanged...
  await page.goto('/today');
  const link = page.getByRole('link', { name: /wideo: technika/ });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute(
    'href',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s',
  );
  await expect(page.getByText('niezweryfikowane')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Potwierdź' })).toHaveCount(0);
});
```

Test B — admin verifies:

```ts
test('today: admin can verify the technique video', async ({ page }) => {
  await devLoginAs(page, 'pw-admin@example.test');
  // Idempotent onboarding for the reused admin user: run the same two chat
  // prompts as the other tests ("zaktualizuj profil", "utworz cel testowy");
  // they re-create profile/goal harmlessly on repeat runs.
  // ...same onboarding + seed steps...
  await page.goto('/today');
  await expect(page.getByText('niezweryfikowane')).toBeVisible();
  await page.getByRole('button', { name: 'Potwierdź' }).click();
  await expect(page.getByText('niezweryfikowane')).not.toBeVisible({ timeout: 10_000 });
});
```

Note: the seed route resets `verified:false` on conflict, so the admin test passes on repeat runs.

- [ ] **Step 3: Run the e2e suite**

```bash
# .env.local: LLM_MOCK=true, ADMIN_EMAILS includes pw-admin@example.test
docker compose -f compose.dev.yml up -d app
pnpm test:e2e
```

Expected: all pass (first run after a container recreate can flake on the session-review timing test — rerun once before investigating, per CLAUDE.md).

- [ ] **Step 4: Commit**

```bash
git add e2e/walkthrough.spec.ts
git commit -m "test: e2e admin-gated video verification against the global index"
```

---

## Post-plan checklist (controller, not a task)

- Final `/code-review` on `main..HEAD` (medium effort), fix findings, re-run tests.
- Update `CLAUDE.md` structure notes if reviewers flag drift (exercises module description mentions per-user rows).
- Restore `.env.local` to `LLM_MOCK=false` and recreate the app container after the e2e run.
- Remind the user: production `.env` needs `ADMIN_EMAILS=<author email>` (NOT the pw-admin test address).
