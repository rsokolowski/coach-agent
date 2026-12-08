# Global slug-keyed exercise→video index — design

Date: 2026-06-11
Status: approved (brainstormed in-session; supersedes the per-user `exercises`
table design from item 10 part 3)
Source: second-playtest feedback item 8
(`docs/superpowers/feedback/2026-06-11-second-playtest.md` §8)

## Problem

The exercise→video library is per-user (`exercises`, `unique(user_id, name)`),
but the research pipeline that fills it is deliberately global in spirit:
deterministic, code-enforced, agent-independent. Consequences of the current
shape:

- Every new user re-pays research cost (~$0.02–0.03/exercise + YouTube quota)
  for movements someone else already researched.
- Verification ("Potwierdź") work doesn't accumulate — each user re-verifies.
- Cache keying by exact normalized Polish name misses obvious variants:
  "podciąganie nachwytem" vs "podciąganie na drążku nachwytem" are two rows,
  two research runs, for one movement.

## Decisions (made with the user)

1. **Slug optional, deterministic fallback.** The agent authors an English
   slug per planned exercise; when absent or malformed, the system derives one
   from the Polish name. Old plans keep resolving with zero backfill.
2. **Fully global table; the per-user `exercises` table is dropped.** Nothing
   in the row is per-user: the app is single-locale (pl) and `description_pl`
   (still write-never today) describes the movement. Any future description
   generator MUST be movement-generic — no user context in the prompt.
3. **Verification becomes an admin action** gated by an `ADMIN_EMAILS` env
   allowlist. Non-admins see the verified/unverified badge but no button.
4. **Existing rows are migrated in SQL** with slugs derived by a SQL mirror of
   the TS slugify; researched videos, demo timestamps, and verified flags
   survive. A unit test pins TS/SQL parity.

Duplicate slugs for the same movement (e.g. `pull-up-overhand` vs
`pull-up-on-bar-overhand`) are acceptable: caching still wins in the common
case, and dedup tooling is out of scope for v1.

## Schema

New global table `exercise_videos` (no `user_id`):

```ts
export const exerciseVideos = pgTable(
  'exercise_videos',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    slug: text('slug').notNull(),
    // Polish display name; also the YouTube search input. First author wins.
    namePl: text('name_pl').notNull(),
    descriptionPl: text('description_pl'), // reserved; movement-generic only
    videoUrl: text('video_url'),
    videoTitle: text('video_title'),
    videoAuthor: text('video_author'),
    demoStartSec: integer('demo_start_sec').notNull().default(0),
    verified: boolean('verified').notNull().default(false), // admin-set, global
    researchStatus: text('research_status').notNull().default('pending'),
    // 'pending' | 'done' | 'no_video' | 'failed'
    researchAttempts: integer('research_attempts').notNull().default(0),
    // For LLM-cost attribution on reconciler re-research. Deliberately NOT an
    // FK: a deleted user must not cascade into the global library, and
    // llm_calls.user_id is nullable so a vanished id degrades gracefully.
    createdBy: text('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('exercise_videos_slug_uq').on(t.slug)],
);
```

Row-lifecycle semantics (status guard, attempt counter, reconciler windows,
"videos written only by the deterministic research job") carry over from the
per-user design unchanged — only the key changes from `(user_id, name)` to
`slug`.

## Slugs

### Authoring (agent)

`PlannedExerciseSchema` (`src/server/agent/shapes.ts`) gains:

```ts
exercise_slug: z.string().max(100).optional(),
```

System prompt (`prompts/system.en.md`, plan-authoring section): for every
exercise, author a short English kebab-case slug identifying the movement
(`pull-up-overhand`, `pike-push-up`, `dead-hang`), and reuse the same slug for
the same movement across days, weeks, and plan rewrites. Variations that
change the movement get their own slug (`pull-up-l-sit`); rep/tempo/load
changes do not.

### Derivation (code)

One pure function in `src/server/exercises/slug.ts`:

```ts
const PL_MAP: Record<string, string> = {
  ą: 'a', ć: 'c', ę: 'e', ł: 'l', ń: 'n', ó: 'o', ś: 's', ź: 'z', ż: 'z',
};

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
```

**Every consumer** computes the effective slug the same way:

```ts
const slug = slugifyExercise(ex.exercise_slug ?? ex.exercise_name);
```

Slugify is idempotent on clean slugs and repairs malformed LLM output
(uppercase, spaces, Polish words) instead of failing the plan write. An empty
result (name with no Latin letters or digits) means: skip — no research row,
no video chip, never an error.

### SQL mirror (migration only)

```sql
trim(both '-' from
  regexp_replace(
    translate(name, 'ąćęłńóśźż', 'acelnoszz'),
    '[^a-z0-9]+', '-', 'g'))
```

Stored names are already normalized lowercase (`normalizeExerciseName`), so
the SQL mirror doesn't need case folding. A unit test pins TS/SQL parity on
sample names (diacritics, multi-space, punctuation) by asserting the TS
function reproduces fixture outputs computed from the SQL expression.

## Component changes

### Store (`src/server/exercises/store.ts`)

Rework around the new key. Same function inventory, new signatures:

- `getVideosBySlugs(slugs: string[]): Promise<ExerciseVideoRow[]>` — no userId.
- `createPendingVideos(entries: Array<{ slug, namePl }>, createdBy: string): Promise<string[]>`
  — `onConflictDoNothing` on slug; returns slugs actually inserted.
- `touchPendingVideo(slug)`, `getVideoStatus(slug)`, `markResearchStarted(slug)`,
  `markResearched({ slug, video, descriptionPl? })` — drop userId.
- `setVideoVerified(id: string): Promise<boolean>` — drop userId scoping
  (admin-gated at the route instead).
- `listStalePendingVideos(maxAgeMs)` returns `{ slug, createdBy, researchAttempts }`;
  `failExhaustedPendingVideos(maxAgeMs)` unchanged in spirit.
- `sanitizeVideo` and `normalizeExerciseName` unchanged.

### Trigger (`src/server/exercises/trigger.ts`)

For each planned exercise compute
`{ slug: slugifyExercise(exercise_slug ?? exercise_name), namePl: normalizeExerciseName(exercise_name) }`,
drop empty slugs, dedupe by slug (first name wins), insert pending rows with
`createdBy = userId`, enqueue research **only for slugs actually inserted**.
A movement any user already researched is an instant cache hit: no row, no
job, no cost. Failures still never fail the plan write.

### Research job (`research.ts`, `enqueue.ts`, `runner.ts`)

- `enqueueExerciseResearch({ userId, slug })`; payload `{ slug }`.
- Runner back-compat: a queued legacy payload `{ exerciseName }` (rows
  enqueued before the deploy) maps to `slug = slugifyExercise(exerciseName)`.
- `researchExercise({ userId, slug })` loads the row by slug, uses `namePl`
  as the YouTube search input, runs the identical search → oEmbed →
  watch-gate → confirm pipeline, writes via `markResearched({ slug, ... })`.
  The pre-flight status guard (skip when already resolved) keys on slug.
  `userId` is used only for `recordLlmCall` cost attribution.

### Reconciler (`reconcile.ts`)

Same stale-pending sweep against `exercise_videos`; re-enqueues with
`userId = createdBy` (nullable — `recordLlmCall` tolerates null).

### Resolution: /today page (`src/app/(app)/today/page.tsx`)

Build `slugByName` from today's payload exercises
(`slugifyExercise(exercise_slug ?? exercise_name)`), fetch
`getVideosBySlugs`, key the client-facing `videos` record by RAW
`exercise_name` exactly as today. Also pass `isAdmin` (session email ∈
`ADMIN_EMAILS`) down to gate the verify button.

### Resolution: chat tool (`tools/exercises.ts`)

`exercise_lookup` keeps `exercise_name` (required) and gains
`exercise_slug` (optional); computes the effective slug the standard way and
reads the global table. Tool description updated: the library is global,
shared across users.

### Verify route (`src/app/api/exercises/[id]/verify/route.ts`)

Keeps its path (`id` = global row id). New guard: session email must be in
`ADMIN_EMAILS`, else 403 `{ error: 'forbidden' }`. Helper
`isAdminEmail(email: string | null | undefined): boolean` in
`src/server/admin.ts` parses the comma-separated env var (trimmed,
case-insensitive); empty/unset var means nobody is admin.

### UI (`src/ui/today/*`)

`TodayClient`/`TodayList`/`SessionLogger` accept `isAdmin?: boolean`; the
"Potwierdź" button renders only when `isAdmin && !verified`. Badge behavior
("niezweryfikowane"/verified state) unchanged for everyone.

### Dev seed route (`/api/dev/seed-plan-item`)

`withVideo: true` seeds an `exercise_videos` row (slug derived from the
seeded exercise name) instead of a per-user `exercises` row.

## Migration

One generated Drizzle migration plus hand-written data SQL, in order:

1. `CREATE TABLE exercise_videos` (+ unique index on slug).
2. Copy rows:

```sql
INSERT INTO exercise_videos
  (slug, name_pl, description_pl, video_url, video_title, video_author,
   demo_start_sec, verified, research_status, research_attempts,
   created_by, created_at, updated_at)
SELECT DISTINCT ON (slug) slug, name, description_pl, video_url, video_title,
   video_author, demo_start_sec, verified, research_status,
   research_attempts, user_id, created_at, updated_at
FROM (
  SELECT trim(both '-' from
           regexp_replace(translate(name, 'ąćęłńóśźż', 'acelnoszz'),
                          '[^a-z0-9]+', '-', 'g')) AS slug,
         e.*
  FROM exercises e
) s
WHERE slug <> ''
ORDER BY slug,
         verified DESC,
         (research_status = 'done') DESC,
         updated_at DESC;
```

   Collision policy: verified beats unverified, `done` beats the rest, newest
   wins ties.
3. `DROP TABLE exercises`.

Old plan items (no `exercise_slug` in their payloads) resolve immediately
after the migration via the fallback slug, which is exactly the slug the
migration derived.

## Configuration

- `ADMIN_EMAILS` — comma-separated allowlist. Add to `.env.example` (empty)
  and `.env.local` (the author's email **plus `pw-admin@example.test`** so the
  e2e admin-path test can dev-login as an admin). Production: author's email
  only.

## Error handling

- Empty derived slug → exercise silently has no video (logged at debug, not
  an error).
- Trigger/enqueue failures: logged, never fail the plan write (unchanged).
- Verify: 401 unauthenticated, 403 non-admin, 404 unknown id.
- Research: status guard prevents overwriting resolved rows; attempts cap at
  3 then `failed` (unchanged).

## Testing

Unit (all mocked, host-side, per project rules):

- `slug.ts`: diacritics, multi-space, punctuation, idempotence on clean
  slugs, empty-result case, 100-char cap, TS/SQL parity fixtures.
- Store: conflict-skip on `createPendingVideos`, status guard, verified set
  by id, stale-pending listing with `createdBy`.
- Trigger: dedupe by slug, first-name-wins `namePl`, enqueue only inserted,
  empty-slug skip, rest/close_day gating intact.
- Runner: legacy `{ exerciseName }` payload mapping.
- Verify route: 401/403/404/200 matrix with `ADMIN_EMAILS` set and unset.
- Today page resolution: slug fallback from name, raw-name keying preserved,
  `isAdmin` computed from session email.
- Lookup tool: name-only and slug-supplied paths.

E2e (`e2e/walkthrough.spec.ts`):

- Existing video test updated: seed → video link asserts unchanged; dev-login
  as `pw-admin@example.test` for the verify-click path.
- New assertion: a regular (non-admin) user sees the badge but no
  "Potwierdź" button.

## Out of scope (v1)

- Slug dedup/merge tooling for duplicate movements.
- Localized descriptions or per-user description overrides.
- Admin UI beyond the existing verify button.
- Backfilling `exercise_slug` into existing plan payloads (fallback covers
  them).
