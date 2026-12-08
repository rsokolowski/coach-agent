# Account deletion — design

Date: 2026-06-16
Status: approved

## Purpose

Give the user a self-service way to **permanently delete their account** from
the app, triggered from the account menu (the avatar/"picture icon" in the
header). The action is irreversible and gated behind a type-to-confirm step.

The design question this resolves: a true hard delete vs. preserving data for
audit and per-user budget counting. The chosen answer is **hard delete of the
person, keep a de-identified ledger** — which is exactly what the schema was
already built to support.

## The schema already anticipates this

Two deliberate choices in `src/server/db/schema.ts` mean a hard delete does the
right thing for cost/contribution history without any special handling:

- `llm_calls.userId` is `onDelete: 'set null'` — cost rows **survive** a deleted
  user, just de-identified. The daily-budget query (`getUserLlmSpendSince`)
  filters by `user_id`, so nulled rows simply stop matching.
- `exercise_videos.createdBy` is intentionally **not** an FK ("a deleted user
  must not cascade into the global library") — the shared video index is
  untouched by a deletion.

Everything else personal already cascades from the `user` row: `chat_messages`,
`agent_audit`*, `goals` (→ `goal_profile`, `goal_workbook`, `plan_items`,
`charts`, `day_summaries`), `user_profile`, `photos`, `agent_jobs` (→
`agent_job_events`), `feedback`, `legal_acceptances`, plus NextAuth `accounts`
and `sessions`.

\* `agent_audit` is the **one** table that currently cascades but shouldn't, if
we want an audit trail to survive a delete. That is the only schema change this
feature needs.

## On the budget concern

`TRAINER_DAILY_BUDGET_USD` is a **rolling-24h cap on a live user**. A deleted
user has no budget to count. The only way deletion interacts with the budget is
delete-then-re-register to reset the 24h window — and re-registration is gated
by the email allowlist (a tiny, trusted group). We accept this: after deletion,
a fresh sign-in creates a brand-new `user.id` with a fresh budget window. Not a
threat worth designing against for this audience.

## Decision

**Hard delete + keep the de-identified ledger:**

| Data                                              | After delete                         |
| ------------------------------------------------- | ------------------------------------ |
| `user` row                                        | DELETED                              |
| chat, goals, plans, workbook, charts, summaries   | GONE (cascade)                       |
| profile, photos (rows), jobs, feedback, terms     | GONE (cascade)                       |
| NextAuth `accounts`, `sessions`                   | GONE (cascade) → logged out          |
| on-disk `users/{uid}/` (KB notes + photo files)   | `rm`'d                               |
| `llm_calls`                                       | KEPT, `user_id = NULL` (already)     |
| `agent_audit`                                      | KEPT, `user_id = NULL` (**change**)  |
| `exercise_videos`                                 | untouched (not FK'd)                 |

## Non-goals

- **No soft delete / anonymize-in-place.** "Permanent" means the row is gone.
- **No grace period or undo.** No tombstone-then-purge job.
- **No admin "delete another user".** Self-service only; a user deletes their
  own account, identified by their session.
- **The allowlist is not touched.** Self-delete does not edit
  `allowed-emails.txt` (admin-managed, a separate file). A deleted user remains
  allowed and may sign up again as a new user. Removing someone for good stays
  an admin action.

## Schema change

`agent_audit.userId`: drop `notNull`, change `onDelete: 'cascade'` →
`onDelete: 'set null'` — mirroring `llm_calls.userId` exactly (`set null`
requires the column be nullable). `pnpm db:generate` → inspect SQL → applied on
boot by `scripts/migrate.ts`.

This preserves the mutation-audit trail after a user is gone, de-identified. It
does not affect any existing read path: audit rows are written by mutation tools
with a known `userId` and are not otherwise queried by `user_id` in app code.

**Scope of "de-identified":** this nulls the FK link only — it does NOT scrub the
audit row contents. Unlike `llm_calls` (token counts + cost), `agent_audit`
retains the tool `input`/`result` JSONB, which can contain user-authored text
(workbook/KB/profile/plan edits), and its `goal_id` becomes a dangling uuid once
the goal cascade-deletes. This is intentional and is the whole point of keeping
the audit trail — the content *is* the audit. For this trusted n=1 audience that
tradeoff is accepted; a stricter "erase the person's content too" variant (redact
the JSONB for the deleted user's rows in the same statement) is a possible future
follow-up, deliberately out of scope for v1.

## Deletion routine — `src/server/account/delete.ts`

A pure, server-side, unit-testable function:

```
deleteUserAccount(userId: string): Promise<void>
```

1. Guard: throw if `userId` is empty or contains a path separator (`/` or `\`)
   — defensive, since the value feeds an `rm` path. (In practice it is a
   session-derived UUID, never user input.)
2. `log.info({ userId }, 'account.delete')` — a pino tombstone. This is a
   **user action, not an agent tool**, so it deliberately does NOT write to
   `agent_audit` (that table is for LLM tool calls; CLAUDE.md rule 3).
3. `DELETE FROM "user" WHERE id = $1` — a single statement, atomic on its own.
   The DB does the rest via the FKs above (cascade for personal tables, set-null
   for the ledger), all within that one statement. No explicit transaction
   wrapper is needed since there is only one write.
4. After the delete, best-effort
   `rm -rf ${getDataRoot()}/users/{userId}` (KB + photo files), using
   `fs.rm(dir, { recursive: true, force: true })`. Wrapped in try/catch: on
   failure, `log.warn` and swallow — the account is already gone; a leftover
   directory is harmless disk, not a correctness problem.

**Ordering rationale:** DB first. If the fs `rm` fails, the source of truth is
still deleted and the user is logged out; the orphaned dir can be reaped later.
The reverse order could delete files for a user whose row then fails to delete.

## Server action + wiring

Mirrors the existing `logoutAction` in `src/app/(app)/layout.tsx`:

```ts
async function deleteAccountAction() {
  'use server';
  const session = await auth();
  if (!session?.user?.id) redirect('/login');
  await deleteUserAccount(session.user.id);
  await signOut({ redirectTo: '/' });
}
```

`signOut` runs after the cascade has already removed the session row — it just
clears the cookie and redirects (deleting an already-gone session row is a
no-op). The action is passed into `AccountMenu` alongside `logoutAction`.

Error handling: if `deleteUserAccount` throws (rare DB error), the action throws
before `signOut`; Next renders its error boundary and the user can retry.
Nothing partial is exposed because the delete is a single atomic statement.

## UI

### `AccountMenu.tsx`

Add a destructive-styled menu item **"Usuń konto"** (red text, `Trash2` icon
from `lucide-react`) at the bottom of the menu, visually separated from the
benign items. Clicking it closes the menu and opens `DeleteAccountModal` (same
local-state modal pattern already used for `AboutMeModal` / `FeedbackModal`).
`AccountMenu` receives `deleteAccountAction` as a prop from the layout.

### `DeleteAccountModal.tsx`

- Warning copy: what is permanently erased (cel, plan, historia czatu, zdjęcia,
  notatki) and that it cannot be undone.
- A text input. The confirm button **"Usuń konto"** stays `disabled` until
  `input.trim().toLocaleUpperCase('pl')` equals the confirm token `USUŃ`
  (sourced from `messages/pl.json`, so the comparison and the displayed word
  never drift).
- Confirm submits a `<form action={deleteAccountAction}>`. As with the logout
  form, there is **no** `onClick` teardown that would unmount the form mid-submit
  — the `signOut` redirect tears the page down.
- A **"Anuluj"** button closes the modal without acting.

## i18n — `messages/pl.json`, `Account` namespace

New keys (Polish content, English key names): `deleteAccount` (menu item),
`deleteTitle`, `deleteBody`, `deleteConfirmPrompt`, `deleteConfirmWord` (`USUŃ`),
`deletePlaceholder`, `deleteButton`, `cancel`. No hardcoded Polish in
components.

## Testing

- **Unit** (`tests/server/account/delete.test.ts`): mock `@/server/db/client`
  and `node:fs/promises` at the module boundary (project convention — no real DB
  or fs).
  - Asserts the `user`-row delete is issued for the given id.
  - Asserts `fs.rm` is called with `${dataRoot}/users/{uid}` and
    `{ recursive: true, force: true }`.
  - Asserts the path-separator / empty-id guard throws before any DB or fs call.
  - Asserts an fs `rm` rejection is swallowed (function still resolves).
- **e2e** (`e2e/walkthrough.spec.ts`): fresh `devLogin` → open the account menu
  → click "Usuń konto" → confirm button disabled → type `USUŃ` → button enables
  → submit → lands on `/` → navigating to `/today` redirects to `/login` (the
  session is genuinely gone). Uses the existing isolated stack (mock LLM +
  dev-login); each test already uses a unique email, so deleting that user does
  not affect others.

## Migration

`agent_audit` FK change is the only migration: `pnpm db:generate` → inspect the
generated SQL (it should `ALTER` the column to drop `NOT NULL` and replace the
FK constraint with `ON DELETE SET NULL`) → applied on boot by
`scripts/migrate.ts`. No data backfill needed; existing audit rows keep their
`user_id`.

## Files touched

- `src/server/db/schema.ts` — `agent_audit.userId` → nullable + `set null`.
- `drizzle/****_*.sql` (+ meta) — generated migration.
- `src/server/account/delete.ts` — new `deleteUserAccount`.
- `src/app/(app)/layout.tsx` — `deleteAccountAction`, passed to `AccountMenu`.
- `src/ui/account/AccountMenu.tsx` — "Usuń konto" item + modal wiring + new prop.
- `src/ui/account/DeleteAccountModal.tsx` — new confirm modal.
- `messages/pl.json` — `Account` namespace additions.
- `tests/server/account/delete.test.ts` — new unit test.
- `e2e/walkthrough.spec.ts` — new e2e case.
