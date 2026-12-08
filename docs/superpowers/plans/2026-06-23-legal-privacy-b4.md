# Implementation plan — B4 Legal / privacy (going-public Phase A)

Governing design: `docs/superpowers/specs/2026-06-22-alpha-hardening-design.md` §B4 (B4.1–B4.5)
and an internal launch-readiness review (not included in the public repo).

Goal: ship the legal/privacy surfaces that are the remaining Phase-A `[BLOCKER]`s — a real
`/privacy` page, **unbundled explicit Art. 9 health-data consent** (the keystone), a
`/sub-processors` page, a manual data-export runbook + script, and an internal breach-response
plan. All legal text is **lean-but-honest, drafted in Polish, clearly marked as a draft pending
lawyer review before Phase B** — do not overclaim safeguards (no "signed DPAs", no transfer
mechanism that is not actually in place). Honest current envelope only.

## Global Constraints (every task; copy into every reviewer prompt)

- **Localization split (CLAUDE.md rule 5):** all user-visible Polish lives in `messages/pl.json`.
  No hardcoded Polish in components. English for code identifiers, env-var names, comments.
- **No real PII in the repo.** The data-controller identity (legal name, contact, address/location)
  is read **only from env vars** (`LEGAL_CONTROLLER_NAME`, `LEGAL_CONTROLLER_CONTACT`,
  `LEGAL_CONTROLLER_LOCATION`). **No defaults to any real value.** When a var is unset, render a
  visible, obviously-placeholder marker (a Polish string like "[nie skonfigurowano]"), and in
  `NODE_ENV==='production'` emit a `log.warn` once so an unset controller identity is noticed.
  Never default the contact to a real email.
- **Honest legal text.** Reflect current reality: controller is a natural person (bare individual);
  friends-only alpha; legal basis = Art. 9(2)(a) explicit consent for health data + legitimate
  interest where applicable; sub-processors disclosed by **category + country + safeguard** per
  spec §3.1 (Google/Gemini — US, EU-US DPF; OpenRouter + pinned US/EU upstreams — zero-retention,
  SCCs). Do NOT claim direct host DPAs are signed (that is a Phase-B lawyer item). Mark the whole
  policy as draft pending legal review.
- **Server boundary (CLAUDE.md):** server-only code under `src/server/`; never imported into a
  client component without the `'use server'`/route boundary. New pages are server components.
- **Native checkboxes.** The terms form uses native `<input type="checkbox">` (as the existing
  `adult18` box does) — NOT the shadcn/Base-UI Checkbox — so the `aria-labelledby` gotcha does not
  apply. Keep them native.
- **Tests:** `pnpm test` (host vitest) + `pnpm exec tsc --noEmit` + `pnpm test:e2e` must pass before
  each task is marked complete and before the final merge. Mock at module boundaries; no real DB/LLM
  in unit tests.
- **Migration discipline:** schema changes go through `pnpm db:generate`; inspect the generated SQL
  before committing.
- **Commits:** one per task, imperative, scoped prefix (`db:`, `legal:`/`auth:`, `ui:`, `docs:`).

## Pre-flight notes (resolved decisions — implementers must honor)

- `recordTermsAcceptance` currently has THREE callers: `src/app/terms/accept-action.ts`,
  `scripts/eval-models.ts:390`, `scripts/eval-providers.ts:90`. Changing its signature requires
  updating all three. The eval scripts are programmatic and should pass a full-consent object.
- `/privacy` and `/sub-processors` are made public by extending `isPublicPath` in
  `src/middleware.ts` (line 14) — do NOT edit the `matcher` regex (these routes already run through
  middleware; they just need to be treated as public, like `/` and `/login`). They are top-level
  routes (not under `(app)/`), so the `(app)` layout terms-gate does not apply to them.
- The export script (Task 5) should mirror the personal-table enumeration in
  `src/server/account/delete.ts` so export and erasure stay in sync (same tables).

---

## Task 1: Extend `legal_acceptances` with a `consents` jsonb column + consent-aware recording

**Files:** `src/server/db/schema.ts`, `src/server/db/queries.ts`, new migration under `drizzle/`,
`scripts/eval-models.ts`, `scripts/eval-providers.ts`, `tests/server/db/*` (or existing legal test).

1. Add a nullable `consents jsonb('consents')` column to `legalAcceptances` in `schema.ts`. Nullable
   with no default: existing rows (all at older `TERMS_VERSION`s) stay `NULL` and re-gate anyway; only
   new rows at the new version carry the consent set. Add a short comment explaining why it is the
   proof-of-consent audit trail (GDPR demonstrability, Art. 7(1)).
2. Define a small typed shape for the consent set in TS (e.g. `type GrantedConsents = { terms: boolean;
   health: boolean; adult18: boolean }`) co-located with `recordTermsAcceptance`. Store it verbatim
   as jsonb.
3. Change `recordTermsAcceptance(userId, consents)` to accept and persist the consents object on the
   inserted row. Keep the `onConflictDoNothing` idempotency on `(userId, version)`.
4. Leave `hasAcceptedCurrentTerms` as a row-at-current-version check (the three required checkboxes
   are enforced at submit time, so a row at the new version implies all three were granted).
5. Update the two eval-script callers to pass `{ terms: true, health: true, adult18: true }`.
6. `pnpm db:generate`; inspect the SQL (a single `ADD COLUMN consents jsonb`).
7. Unit test: recording writes the consents jsonb; re-recording the same version is idempotent
   (existing legal-queries test pattern). Mock the db client at the module boundary per CLAUDE.md
   rule 9 — follow whatever the existing `recordTermsAcceptance`/`hasAcceptedCurrentTerms` test does;
   if none exists, add one.

Done when: tsc clean, migration generated + inspected, unit tests green, both eval scripts compile.

---

## Task 2: Bump `TERMS_VERSION`, redesign `/terms` to three unbundled required consents

**Files:** `src/server/legal.ts`, `src/app/terms/page.tsx`, `src/app/terms/accept-action.ts`,
`messages/pl.json` (`Terms.*`), `e2e/helpers.ts`, `e2e/walkthrough.spec.ts`.

1. Bump `TERMS_VERSION` to `'2026-06-23'`. (This re-gates everyone — expected and intended.)
2. `/terms/page.tsx`: replace the single `adult18` checkbox with **three separate required
   checkboxes**, each a native `<input type="checkbox">` with a distinct `name`:
   - `acceptTerms` — accept the regulamin (link to `/terms` content already on the page).
   - `consentHealth` — **explicit** consent to processing health data (body metrics, injuries,
     photos) including transfer to the disclosed AI sub-processors under the disclosed safeguard.
     The label must reference `/privacy` and `/sub-processors` via `next/link`.
   - `adult18` — 18+ self-attestation (preserve the existing wording/key).
   Keep the existing decline button + `alreadyAccepted` branch. Order the boxes terms → health → 18+.
3. `accept-action.ts`: validate **all three** are `'on'`. On any missing box, redirect back with a
   specific error param identifying which group failed (e.g. `?error=terms|health|adult`), and DO NOT
   record anything. When all three present, call `recordTermsAcceptance(userId, { terms: true,
   health: true, adult18: true })` then `redirect('/chat')`.
4. `messages/pl.json` `Terms.*`: add labels for the two new checkboxes + their error strings + a short
   lead explaining the consents are separate and all required. Keep `adult18`/`adultError`. New text is
   Polish, honest, references the privacy + sub-processors pages.
5. e2e: update `devLoginAs` in `e2e/helpers.ts` to tick all three boxes before submitting. Add/extend a
   walkthrough assertion that submitting with a box unticked stays on `/terms` with the error and does
   NOT enter the app; ticking all three enters `/chat`.

Done when: tsc clean, `pnpm test` green, `pnpm test:e2e` green (terms flow updated), the three-box gate
enforced server-side.

---

## Task 3: `/privacy` page (B4.1)

**Files:** `src/app/privacy/page.tsx`, `src/server/legal.ts` (controller-identity helper),
`src/middleware.ts`, `messages/pl.json` (`Privacy.*`), e2e (a render assertion).

1. Add a server helper (in `src/server/legal.ts` or a new `src/server/legal/identity.ts`)
   `getControllerIdentity()` that reads `LEGAL_CONTROLLER_NAME`/`_CONTACT`/`_LOCATION` from
   `process.env`, returns each value or a sentinel "unset" marker, and `log.warn`s once in production
   when any is unset. **No real defaults.**
2. `src/app/privacy/page.tsx` — a server component rendering, all text from `Privacy.*`:
   controller identity (from the helper), legal basis (Art. 9(2)(a) explicit consent + legitimate
   interest), categories of personal/health data collected, **sub-processors by category + country +
   safeguard** with a `next/link` to `/sub-processors`, retention posture, enumerated data-subject
   rights (access/export/rectification/erasure/withdraw-consent/complaint to UODO) — referencing the
   existing in-app account-deletion flow and the **manual export channel** (Task 5), breach contact,
   and a visible "draft — pending legal review" banner. Date-stamp the policy with `TERMS_VERSION`.
3. `src/middleware.ts`: extend `isPublicPath` (line 14) to also match `/privacy` and
   `/sub-processors`. Do not touch the matcher regex.
4. Link `/privacy` from the `/login` screen and/or the terms page footer so a logged-out visitor can
   reach it.
5. e2e: a logged-out visit to `/privacy` renders (no redirect to `/login`) and links to
   `/sub-processors`.

Done when: tsc clean, page renders logged-out, env-driven identity with unset markers verified, tests
green.

---

## Task 4: `/sub-processors` page (B4.3)

**Files:** `src/app/sub-processors/page.tsx`, `messages/pl.json` (`SubProcessors.*`), e2e.

1. `src/app/sub-processors/page.tsx` — server component, public (already covered by the Task 3
   `isPublicPath` change). A simple localized table/list of current sub-processors, each with
   **purpose + country + safeguard**, per spec §3.1:
   - Google (Gemini API — the "eyes": photo-describe, exercise research, clip vision) — US — EU-US DPF.
   - OpenRouter + the pinned US/EU upstreams (the trainer brain — DeepSeek; pinned via
     `OPENROUTER_PROVIDER_ROUTING`) — US/EU — SCCs + zero-retention.
   - (Hosting/infra) self-hosted (EU), controller-operated.
   Plain informational content (editable without a `TERMS_VERSION` bump — it is not a consent surface).
   A line stating swaps inside the disclosed envelope need no re-consent; adding a new jurisdiction is a
   material change requiring notice.
2. `messages/pl.json` `SubProcessors.*`.
3. Linked from `/privacy` (Task 3 already adds the link) and back-linked to `/privacy`.
4. e2e: renders logged-out; reachable from `/privacy`.

Done when: tsc clean, renders, linked both ways, tests green.

---

## Task 5: Manual data-export script + breach-response plan (B4.4 + B4.5)

**Files:** `scripts/export-user-data.ts`, `docs/breach-response.md`, `docs/deploy.md` (a short
"data-subject requests" runbook section, or a new `docs/data-subject-requests.md`), and the export
channel/SLA wording already referenced from `/privacy` (Task 3).

1. `scripts/export-user-data.ts` — a standalone Node script (run on the prod host / against prod DB, like
   `scripts/migrate.ts`): takes a user email or id (argv) + `DATABASE_URL` + `DATA_ROOT` from env;
   queries all of that user's rows across the personal tables **mirroring the enumeration in
   `src/server/account/delete.ts`** (profile, goals, plan_items, sessions, day_summaries, workbook,
   chat_messages, photos manifest, legal_acceptances, etc.); reads/copies the user's on-disk
   `kb/**.md` and photo files (or at least a manifest of paths + sizes); writes a single JSON bundle
   (+ copied files) to an output directory. Read-only against the DB. Structured `pino`/console output
   of what was exported. If a pure bundle-shaping helper is extracted, add one small unit test for it;
   otherwise the gate is `tsc --noEmit` + a documented manual dry-run (scripts are not unit-tested in
   this project — match `scripts/migrate.ts`/`eval-*.ts`).
2. `docs/breach-response.md` — a one-page internal plan: detection sources, severity triage, the
   72-hour UODO notification clock (Art. 33), what a notification must contain, affected-user
   notification (Art. 34), the contact, and a post-incident review step. Honest and minimal.
3. Document the export **request channel + SLA** (e.g. email the controller contact; fulfilled within
   the GDPR one-month Art. 12(3) window) in the runbook and ensure `/privacy` references it.

Done when: tsc clean, script compiles and has a documented invocation, both docs present, `/privacy`
references the export channel.

---

## Task 6: Documentation status reconciliation

**Files:** `docs/superpowers/specs/2026-06-22-alpha-hardening-design.md` (B4 status),
the internal launch-readiness review (BLOCKER → RESOLVED
for the legal/privacy items), `.env.example` (add the `LEGAL_CONTROLLER_*` vars, `git add -f`).

1. Mark B4.1–B4.5 done in the alpha-hardening spec; flip the §2.2 legal/privacy `[BLOCKER]`s to
   `[RESOLVED]` in the launch-readiness review (privacy policy, unbundled Art. 9 consent), noting
   what remains a non-code Phase-B gate (lawyer review of the drafted text; direct host DPAs).
2. Add the three `LEGAL_CONTROLLER_*` env vars to `.env.example` (use `git add -f` — `.gitignore`
   swallows `.env*`) with placeholder, non-real values + a comment that production sets them on the
   prod host `.env`.

Done when: docs reflect shipped state; `.env.example` documents the new vars.

---

## Final whole-branch review

After Task 6: run `pnpm test`, `pnpm exec tsc --noEmit`, `pnpm test:e2e`, then a final whole-branch
code review (most-capable model) + a `/security-review`-style pass (this is auth/consent + a
PII-export script + a public route opened in middleware — security-sensitive per the global
instructions). Then `finishing-a-development-branch`.
