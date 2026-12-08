# User feedback — design

Date: 2026-06-12
Status: approved

## Purpose

Let the user submit free-text feedback from any screen, with enough context
(URL, screenshot) that the developer + Claude can act on it later without a
reproduction session. Feedback lands in the DB; processing is a separate,
explicitly invoked step (a Claude Code session pulling items via a script).

## UX

- A small **floating button** rendered by the app shell
  (`src/app/(app)/layout.tsx`), fixed bottom-right, above the bottom nav.
  It is NOT a nav tab — the nav stays 4 daily-use views; feedback is an
  action, not a destination.
- Tapping opens a shadcn dialog with a textarea and a submit button.
  All strings Polish, in `messages/pl.json` under a `Feedback` namespace.
- On submit:
  1. Close the dialog (so it is not in the screenshot).
  2. Render the page DOM to PNG with `modern-screenshot` (`domToPng`).
  3. POST text + metadata + image to `/api/feedback`.
  4. Show a brief Polish thank-you confirmation.
- Screenshot capture failure is **non-fatal**: the feedback still submits
  with a null screenshot.

## Data model

New `feedback` table in `src/server/db/schema.ts`:

| column       | type                  | notes                                  |
| ------------ | --------------------- | -------------------------------------- |
| `id`         | uuid pk               |                                        |
| `userId`     | fk → `user`, cascade  | submitter                              |
| `text`       | text, not null        | the feedback message                   |
| `url`        | text, not null        | `location.pathname + search`           |
| `viewport`   | text, not null        | e.g. `390x844`                         |
| `userAgent`  | text, not null        | from the request header                |
| `screenshot` | bytea, nullable       | PNG bytes; null if capture failed      |
| `status`     | text, default `'new'` | `new` \| `processed`                   |
| `createdAt`  | timestamptz, not null |                                        |

Screenshot bytes live **in the DB** (not on disk): n=1 usage, occasional
feedback, ~200–500 KB per PNG — one store, one backup, and the pull script
needs only `DATABASE_URL`. This deliberately diverges from the photos
pattern (fs storage), which exists for higher-volume user content.

## API

`POST /api/feedback` (`src/app/api/feedback/route.ts`, Node runtime,
auth-gated by the existing middleware):

- Accepts `FormData`: `text`, `url`, `viewport` fields + optional
  `screenshot` Blob (no base64 inflation).
- Validation (zod): `text` non-empty, screenshot ≤ 5 MB, type `image/png`.
- Inserts the row with `userId` from the session; returns `201 { id }`.
- No GET/list endpoint for v1 — consumption happens via the pull script.

## Pull script

`scripts/feedback.ts`, exposed as pnpm scripts:

- `pnpm feedback` — list `status='new'` items: id, createdAt, user email,
  url, viewport, text; write each screenshot to a local temp dir and print
  the path so Claude can view it. `--all` includes processed items.
- `pnpm feedback:done <id...>` — set `status='processed'`.
- Connects via `DATABASE_URL` (same convention as `scripts/migrate.ts`,
  including the `.env` vs `.env.local` caveat). For production data, run
  on the prod host or over an ssh tunnel.
- Deliberately minimal; the processing workflow will be iterated on in
  future sessions.

## Dependencies

- `modern-screenshot` (client-side DOM → PNG). Chosen over
  `getDisplayMedia` (permission prompt + poor mobile support) and over
  no-screenshot (loses visual context). Known limitation: ~95% CSS
  fidelity; acceptable for feedback context.

## Testing

- Unit: API route validation paths and happy path (mocked DB);
  `FeedbackButton` dialog renders, submits, and survives a screenshot
  failure (mock `modern-screenshot`).
- E2E: from `/today`, open the dialog, type text, submit, assert the
  success state. No pixel assertions — real-browser capture is covered
  implicitly by the e2e run.
- Per project rules: no real DB or network in unit tests.

## Out of scope (YAGNI)

Admin browsing UI, notifications, categories/ratings, console-log capture,
editing or deleting feedback, rate limiting (single allowlisted user).
