# Access requests — design

**Status:** approved 2026-06-20. Implementation in branch `worktree-access-requests`.

## Problem

The app is invite-only, gated by an email allowlist file (`AUTH_ALLOWED_EMAILS_FILE`,
`/data/allowed-emails.txt` in prod, hot-reloaded via mtime). A visitor who is not on the
allowlist hits a dead end: the landing's sign-in CTAs send them to Google, which bounces
back to `/login?error=AccessDenied`. There is no way for an interested person to ask for
access, and no in-app way for the author to review and grant it.

This feature adds (1) a public access-request form on the landing page, (2) a `access_requests`
table, and (3) an author-only admin page to approve (→ email appended to the allowlist file)
or reject requests, with the decision written back to the row.

## Decisions (from brainstorming)

- **Admin gating: env var `ADMIN_EMAILS`** (comma-separated), checked case-insensitively
  against the signed-in Google email. No migration, matches the existing env-config style
  (`AUTH_ALLOWED_EMAILS_FILE`). Non-admins get `notFound()` (404 — the route is invisible).
- **Form fields:** `email` (required), `source` ("Skąd o nas wiesz?", required), `name`
  ("Imię", optional). No goal/why field — deliberately kept lean.
- **On approval: no applicant notification.** The app has no email/SMTP infra (Google OAuth
  only). Approve = append to allowlist + flip status; the author reaches out / the applicant
  retries sign-in. Sending email is explicitly out of scope.
- **Submit transport: a server action**, not a new API route. The form is embedded in the
  public landing (`/`), which already uses server actions (`signInAction`) and is the only
  non-`/login` unauthenticated path the middleware allows. A new `/api/access-request` would
  be 307-redirected to `/login` for unauthenticated POSTs unless added to the middleware
  matcher exclusion list — a security-sensitive surface we'd rather not widen. (This is why
  we diverge from the `feedback` feature's API-route pattern: feedback fires from an
  authenticated modal anywhere in the app with a screenshot blob; this form does not.)

## 1. Data model

New Drizzle table `access_requests` (mirrors the `feedback` table's status pattern), in
`src/server/db/schema.ts`:

| column | type | notes |
|---|---|---|
| `id` | uuid pk (`defaultRandom`) | |
| `email` | text not null | as typed by the applicant |
| `name` | text (nullable) | optional |
| `source` | text not null | "how did you hear" |
| `status` | text not null default `'pending'` | `pending` \| `approved` \| `rejected` |
| `created_at` | timestamptz not null default now | |
| `reviewed_at` | timestamptz (nullable) | set on accept/reject |
| `reviewed_by` | text (nullable) | admin email — the audit trail |

Index `access_requests_status_created_idx` on `(status, created_at)` like `feedback`.
No `agent_audit` row — that table is agent-tool-scoped; `reviewed_at`/`reviewed_by` on the
row itself is the audit record here.

Migration: `pnpm db:generate` → inspect the generated SQL in `drizzle/` → applied on app boot.

## 2. Public submit flow

- **Client component** `src/ui/landing/AccessRequestForm.tsx` (`'use client'`), using
  `useActionState`, rendered inside a new landing section. Fields: email, name (optional),
  source. Plus a visually-hidden **honeypot** input (e.g. `company`) — non-empty ⇒ treat as
  success but drop silently.
- **Server action** in `src/ui/landing/actions.ts` (alongside `signInAction`) — `'use server'`.
  Validates input with **zod**:
  - `email`: valid email, ≤ 254 chars (trimmed, lowercased for storage comparison but stored as typed)
  - `name`: optional, ≤ 100 chars
  - `source`: required non-empty, ≤ 500 chars
  - On validation failure return a field-level error state for `useActionState` to render
    (Polish messages from `messages/pl.json`).
- **Store module** `src/server/access-requests/store.ts`:
  - `createAccessRequest({ email, name, source })`: **dedup** — if a `pending` row already
    exists for the same canonicalized email (reuse `canonicalizeEmail`), bump its `created_at`
    instead of inserting a duplicate; otherwise insert. (An already-`approved`/`rejected`
    email may create a new pending row — that's fine, the author re-decides.)
  - `listAccessRequests()` / status-mutating helpers used by the admin page (see §3).
- **Success UX:** the form is replaced by inline confirmation copy that sets expectations
  ("Dzięki! Sprawdzę Twoją prośbę i odezwę się.") — since there is no automated email.
- **Spam:** honeypot + the length caps above. No rate-limiting/Redis (n=1, low traffic) —
  explicitly deferred; note it in code if a simple guard is cheap.

## 3. Admin flow + allowlist write

- **Route:** `src/app/admin/access-requests/page.tsx` — a standalone route **outside** the
  `(app)` bottom-nav group (no nav shell). `export const runtime = 'nodejs'` (it touches the
  DB and filesystem).
- **Gating:** middleware already forces login on `/admin/*`. The page additionally calls
  `isAdmin(session.user.email)`; if false ⇒ `notFound()`. Helper `src/server/admin.ts`:
  - `isAdmin(email)`: parse `process.env.ADMIN_EMAILS` (comma-separated, trim, lowercase),
    return membership. Empty/unset ⇒ deny all (fail closed).
- **List:** all requests, **pending first** then by `created_at` desc. Show email, name,
  source, created_at, status, reviewed_by. Pending rows get **Zaakceptuj / Odrzuć** buttons.
- **Actions:** server actions on the admin page (authenticated; re-check `isAdmin` server-side
  inside the action — never trust the page render alone), then `revalidatePath`.
  - `approveRequest(id)`: load row → `addEmailToAllowlist(row.email)` → set
    `status='approved'`, `reviewed_at=now`, `reviewed_by=<admin email>`.
  - `rejectRequest(id)`: set `status='rejected'`, `reviewed_at`, `reviewed_by`.
- **Allowlist write:** new exported `addEmailToAllowlist(email)` in `src/server/allowlist.ts`:
  - reads `AUTH_ALLOWED_EMAILS_FILE`; if unset (dev allow-all), **skip the file write**, log a
    warning, and let the DB status flip still happen (so the admin flow is testable in dev by
    pointing the env var at a temp file).
  - reads existing lines, canonicalizes + dedups against the existing private `canonicalizeEmail`
    logic (refactor it to be reusable within the module); append `email\n` only if absent,
    ensuring the file ends with a newline first.
  - The existing mtime cache auto-detects the change on the next `isEmailAllowed`, so the new
    user can sign in immediately — no manual cache bust required (resetting `cache = null` is a
    cheap belt-and-suspenders if convenient).
  - Concurrency: single VM, one admin, low volume — a read-modify-write is acceptable; note
    the (negligible) lost-append risk in a comment rather than adding locking.

## 4. Landing integration

- New section component in `src/ui/landing/sections.tsx` (or a sibling), `id="dostep"`,
  titled "Poproś o dostęp", styled with the existing card idiom
  (`rounded-2xl border border-[#2a2440] bg-[#14111f]`, the `GLOW` background where it fits).
  It **absorbs/replaces the current `ClosingCta`** as the closing section — the form is the
  closing call to action.
- Keep the **nav "Zaloguj się"** and the hero sign-in CTA for returning allowlisted users.
  The hero's secondary link may point to `#dostep`. No other landing redesign.
- All user-visible strings in `messages/pl.json` (new `AccessRequest` namespace, plus any
  `Landing` additions). Admin UI strings in Polish too, per the project's localization rule.

## 5. Config & deploy

- Add `ADMIN_EMAILS=` to `.env.example` (remember `git add -f .env.example`).
- Set `ADMIN_EMAILS` in dev `.env.local` and in the prod host `.env` (prod). Document in
  `docs/deploy.md` if a deploy-affecting note is warranted.
- Prod accept relies on the app container being able to **write** `/data/allowed-emails.txt`
  (it already reads it). Verify the mount/permissions during deploy; out of scope for the
  code change itself.

## 6. Testing

- **Unit (host vitest, mocked DB/fs):**
  - `isAdmin`: parsing, case-insensitivity, empty/unset ⇒ deny.
  - `addEmailToAllowlist`: append, dedup (incl. Gmail canonicalization), unset-env skip,
    trailing-newline handling — against a temp file.
  - submit action: zod validation (bad email, missing source, over-length), honeypot drop,
    pending-dedup (mocked store).
- **e2e (`pnpm test:e2e`, mock LLM stack):** public submit happy-path on the landing
  (fill form → confirmation shown). The admin accept/reject flow is covered by unit tests
  rather than e2e, since making the random dev-login email an admin is fiddly.
- Run `pnpm test`, `pnpm exec tsc --noEmit`, `pnpm lint`, and `pnpm test:e2e` before review.

## Out of scope

- Email/SMTP notifications.
- Manual "add arbitrary email" UI in admin (author can edit the file directly via ssh).
- Rate-limiting beyond honeypot + length caps.
- Editing/deleting requests; re-opening a decided request (re-approve simply re-adds to file).
