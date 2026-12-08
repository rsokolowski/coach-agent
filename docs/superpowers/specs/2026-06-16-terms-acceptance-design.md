# Terms acceptance — design

Date: 2026-06-16
Status: approved

## Purpose

As the app opens to a small group of whitelisted friends, collect explicit
acceptance of lightweight terms **after login**, before the user can use the
app. The terms cover three things, scaled to a personal hobby project — not a
formal legal contract:

1. **Health/medical disclaimer** — the coach is not medical advice; train at
   your own risk; consult a doctor; stop if something hurts.
2. **As-is / no warranty** — personal project, no uptime or data-durability
   guarantees.
3. **AI & data notice** — user inputs (chat text, photos, logs) are processed
   by **external AI services** and stored to power the coaching. Wording is
   deliberately **provider-agnostic** — never name a specific model or vendor,
   so it stays accurate if the model changes.

Acceptance is **versioned**: when the terms text changes materially, the
version is bumped in code and every user is re-prompted on their next visit.

## Non-goals

- Not a formal ToS + Privacy Policy. One short Polish document.
- No legal review workflow, no e-signature, no per-clause consent.
- No admin UI for acceptances — they are queryable directly in the DB.

## Terms content & versioning

- The terms text is a Polish document living in `messages/pl.json` under a
  `Terms` namespace (title, intro, the three sections, accept/decline labels).
  Same localization split as the rest of the app — Polish content, English
  meta/code identifiers.
- A single source-of-truth constant `TERMS_VERSION` (e.g. `'2026-06-16'`, a
  date string) lives in code — proposed `src/server/legal.ts`. Bumping this
  constant is the entire mechanism for forcing re-acceptance.
- The version string is **opaque** — any change (date bump) re-gates everyone.
  Keep the value and the `messages/pl.json` text in sync by convention; when
  you edit the text materially, bump the constant.

## Data model

New append-only `legal_acceptances` table in `src/server/db/schema.ts`:

| column       | type                  | notes                                   |
| ------------ | --------------------- | --------------------------------------- |
| `id`         | uuid pk               |                                         |
| `userId`     | fk → `user`, cascade  | who accepted                            |
| `version`    | text, not null        | the `TERMS_VERSION` accepted            |
| `acceptedAt` | timestamptz, not null | `defaultNow()`                          |

- **Append-only**: one row per `(user, version)` — at most one acceptance per
  version, which is the consent record (what was accepted, when). A user
  accumulates one row per version they have accepted over time; that history is
  intentional. Rows are never updated or deleted in normal flow.
- **Unique** index on `(userId, version)`: enforces the one-row-per-version
  invariant, serves as the fast point-read index for the gate check, and lets
  `recordTermsAcceptance` insert with `onConflictDoNothing` (re-accepting the
  same version keeps the first `acceptedAt` — the meaningful consent timestamp).
- "Has the current user accepted the current terms?" = a row exists for
  `(userId, TERMS_VERSION)`.
- Chosen over a jsonb flag on `user_profile` because the audit trail (history of
  versions + timestamps) is the legally meaningful artifact, and version bumps
  become trivial without mutating existing rows.

## Query helpers

In `src/server/db/queries.ts` (where `getActiveGoal` etc. live):

- `hasAcceptedCurrentTerms(userId: string): Promise<boolean>` — true iff a
  `legal_acceptances` row exists for `(userId, TERMS_VERSION)`.
- `recordTermsAcceptance(userId: string): Promise<void>` — insert a row for
  `(userId, TERMS_VERSION)`; no-op if one already exists.

## Flow

1. User signs in via Google (existing allowlist gate unchanged) → redirected to
   `/chat` as today.
2. The `(app)` layout (`src/app/(app)/layout.tsx`), which already runs
   `auth()`, additionally calls `hasAcceptedCurrentTerms(userId)`. If false →
   `redirect('/terms')`.
3. `/terms` (a new route, auth-gated but **outside** the `(app)` gate so it
   does not redirect-loop) renders the terms text and two actions:
   - **Akceptuję** → server action: `recordTermsAcceptance(userId)` then
     `redirect('/chat')`.
   - **Nie akceptuję / Wyloguj** → server action: `signOut({ redirectTo:
     '/login' })`. Declining means a full sign-out; the user cannot use the app
     without accepting.
4. After acceptance the user proceeds normally. On a future `TERMS_VERSION`
   bump, step 2 fails again and they are re-gated once.

### Where `/terms` lives

`/terms` must be reachable by an authenticated user who has **not** yet
accepted, so it cannot sit under the `(app)` layout (that layout is the gate).
It gets its own minimal route/segment with its own light layout (or no shared
layout), still behind the middleware auth gate. It is NOT added to `BottomNav`.

## Enforcement points

The layout gate covers all user-facing pages. To stop a user POSTing past it
before accepting, add the same check to the mutation entry points that a
not-yet-accepted user could otherwise hit:

- The chat SSE route (`src/app/api/chat/route.ts`) and any job-trigger route —
  call `hasAcceptedCurrentTerms(userId)` and return `403` if false, before
  doing any work.

Read-only/health/auth routes are unaffected. This keeps enforcement at two
cheap, explicit choke points (layout + guarded APIs) rather than a per-request
middleware DB read.

## Viewing the terms later

The accepted terms stay **viewable anytime** for an already-accepted user via a
link in the account menu (`src/ui/account/AccountMenu.tsx`) pointing at
`/terms`. When the user has already accepted the current version, `/terms`
renders in a **read-only** mode (no accept action needed) — it detects
acceptance and shows a "już zaakceptowano" state with just a close/back action.
So `/terms` serves double duty: the acceptance gate (not yet accepted) and a
read-only viewer (already accepted).

## i18n

All user-visible strings under a new `Terms` namespace in `messages/pl.json`:
title, the three section bodies, `accept`, `decline`, the already-accepted
state, and the account-menu link label. No hardcoded Polish in components.

## Testing

- **Unit** (`tests/server/...`): `hasAcceptedCurrentTerms` returns false for a
  user with no rows, false for a user whose only row is a *stale* version, true
  for a user with a current-version row. Mock the DB at the module boundary per
  the project convention.
- **e2e** (`e2e/walkthrough.spec.ts`): a fresh dev-login user landing in the app
  is redirected to `/terms`; clicking **Akceptuję** lands them in `/chat` and a
  reload no longer redirects. (Version-bump re-gating is covered by the unit
  test rather than e2e, since bumping `TERMS_VERSION` mid-test is awkward; if
  feasible, add an e2e that seeds a stale acceptance and asserts re-gating.)
- The dev-login path (`/api/dev/login`) creates a user with no acceptance, so
  e2e fixtures naturally start un-accepted — matching the real first-run flow.

## Migration

`legal_acceptances` is a new table: `pnpm db:generate` → inspect SQL → applied
on app boot by `scripts/migrate.ts`. Existing logged-in users have no
acceptance row, so on first visit after deploy they are gated to `/terms` once —
which is the intended behavior (collect consent from everyone, including the
author).

## Files touched

- `src/server/db/schema.ts` — new `legal_acceptances` table.
- `drizzle/****_*.sql` — generated migration.
- `src/server/legal.ts` — `TERMS_VERSION` constant.
- `src/server/db/queries.ts` — `hasAcceptedCurrentTerms`, `recordTermsAcceptance`.
- `src/app/(app)/layout.tsx` — gate check.
- `src/app/terms/...` — new route + acceptance/viewer UI + server actions.
- `src/app/api/chat/route.ts` (+ any job-trigger route) — `403` guard.
- `src/ui/account/AccountMenu.tsx` — "view terms" link.
- `messages/pl.json` — `Terms` namespace.
- Tests as above.
