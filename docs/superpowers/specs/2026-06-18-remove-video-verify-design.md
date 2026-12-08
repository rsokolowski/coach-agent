# Remove exercise-video verification — design

**Date:** 2026-06-18
**Status:** approved (scope), pending implementation
**Branch:** `worktree-remove-video-verify`

## Goal

Delete the admin-only "verify technique video" feature end-to-end. An admin could
mark a curated exercise technique video as *verified* (the "Potwierdź" button on
`/today`), backed by `POST /api/exercises/[id]/verify`, an `ADMIN_EMAILS` gate, and a
`verified` boolean column on `exercise_videos`.

A full surface inventory established two facts that make removal clean:

1. **`verified` has no behavioral effect.** Nothing filters, sorts, prefers, or selects
   videos by it — not the resolver, the research/reconciler pipeline, nor the agent's
   `fetch_exercise_videos` tool. Its only observable effect is the cosmetic
   "niezweryfikowane" badge + "Potwierdź" button on `/today`. Removing it changes which
   video *no user* sees.
2. **`ADMIN_EMAILS` / `isAdminEmail` is used exclusively by verify.** The only two
   importers of `@/server/admin` are the verify route and `/today` page (to decide
   whether to show the button). No `/internal/costs` or other admin surface exists yet.

## Decisions

- **Drop the `verified` column** via a new drizzle migration (not keep it dormant).
- **Remove the admin machinery entirely** (`src/server/admin.ts`, `ADMIN_EMAILS`,
  `isAdmin` props, e2e admin injection). Re-add when `/internal/costs` is actually built.

## Out of scope (do NOT touch)

- The LLM video-*match* judge — "VERIFY the match" in `system.en.md` and "verify the
  match" in `plan.ts` refer to the Gemini judge that checks a video matches an exercise,
  not the admin `verified` flag.
- `scripts/video-verify-experiment.ts` and `docs/experiments/2026-06-10-video-verification.md`
  (the match-experiment, unrelated).
- The inline-video chat path (`fetch_exercise_videos`, `InlineVideo.tsx`) — independent
  of the `/today` resolve path that carries `verified`; it never reads the flag.

## Changes by layer

### Delete outright
- `src/app/api/exercises/[id]/verify/` — the verify endpoint.
- `src/server/admin.ts` — `isAdminEmail` helper.
- `tests/app/api/exercise-verify.test.ts`
- `tests/server/admin.test.ts`

### DB
- New migration in `drizzle/` dropping `exercise_videos.verified` (generated via
  `pnpm db:generate` after editing schema, then the generated SQL inspected).
- `src/server/db/schema.ts` — remove the `verified` column (and its comment).
- `src/server/exercises/store.ts` — remove `setVideoVerified`; remove the `verified: false`
  write in `markVideoResearched`.
- `src/server/exercises/resolve.ts` — remove `verified` from `ResolvedExerciseVideo` type
  and the mapping.

### UI (`/today`)
- `src/ui/today/ExerciseVideoLink.tsx` — remove the "niezweryfikowane" badge, the
  "Potwierdź" button, and the `onVerifyVideo` prop.
- `src/ui/today/TodayList.tsx` — remove the `verifyVideo` handler, `isAdmin` prop, and
  `verified` from `ExerciseVideoInfo`.
- `src/ui/today/PlanItemCard.tsx`, `SessionLogger.tsx`, `TodayClient.tsx` — remove the
  `onVerifyVideo` / `isAdmin` pass-through.
- `src/app/(app)/today/page.tsx` — remove the `isAdminEmail` import and `isAdmin` prop.
- `src/ui/landing/fixtures.ts` — remove `verified` from the demo fixtures.

### i18n
- `messages/pl.json` — remove `videoUnverified`, `verifyVideo`, `confirmVideo` (Today).

### Dev / e2e / config
- `scripts/e2e.ts` — remove the `ADMIN_EMAILS: 'pw-admin@example.test'` injection.
- `e2e/walkthrough.spec.ts` — delete the "admin can verify the technique video" test;
  simplify "technique video renders for a non-admin without the verify button" to assert
  the video renders (no button concept remains).
- `e2e/helpers.ts` — remove `devLoginAs` admin helper **iff** only the verify test uses it
  (verify during implementation; otherwise leave it).
- `src/app/api/dev/seed-plan-item/route.ts` — remove the `verified` writes (route stays).
- `.env.example` — remove `ADMIN_EMAILS`.
- Strip verify fixtures/assertions from `tests/server/exercises/store.test.ts`,
  `tests/ui/today/TodayList.test.tsx`, `tests/ui/today/SessionLogger.test.tsx`,
  `tests/ui/plan/PlanItemReadonly.test.tsx`, `tests/server/exercises/resolve.test.ts`,
  `tests/server/agent/tools/exercises.test.ts`.

### Docs
- `CLAUDE.md` — remove the feature description and `ADMIN_EMAILS` mentions.
- `docs/deploy.md` — remove the verify / `ADMIN_EMAILS` note.
- `.claude/skills/prod-db/references/schema.md` — remove the `verified` column.

## Prod data note

The migration drops the `verified` column (and its cosmetic data) on the next prod boot
(migrations run on app start). Acceptable — the flag has no behavioral value and no other
column or table depends on it.

## Implementation order

1. **DB + server first** (schema → `db:generate` migration → store/resolve), so the type
   removal drives the compiler to every consumer.
2. **UI** — strip the badge/button and the `isAdmin`/`onVerifyVideo` threading.
3. **i18n + dev/config** — remove keys, `ADMIN_EMAILS` injection, seed writes.
4. **Delete** the verify route, `admin.ts`, and their tests.
5. **Tests** — update the affected unit + e2e tests as each layer changes.
6. **Docs** last.
7. Verify: `pnpm exec tsc --noEmit`, `pnpm test`, `pnpm lint`, inspect the migration SQL;
   run `pnpm test:e2e` for the `/today` video flow.

## Verification / success criteria

- No reference to `verified` (the admin flag), `isAdminEmail`, `ADMIN_EMAILS`, or
  "Potwierdź" remains in `src/`, tests, or docs (except the unrelated match-judge usages).
- `tsc`, `pnpm test`, `pnpm lint` all green; migration SQL drops only the column.
- `/today` still renders technique videos; no badge/button.
