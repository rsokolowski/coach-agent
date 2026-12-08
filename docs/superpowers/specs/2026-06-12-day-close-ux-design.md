# Day-close UX overhaul + chat timestamps — design

Date: 2026-06-12
Status: implemented (branch day-close-ux)

## Problem

Live-usage feedback (2026-06-11/12):

1. **Three close-day buttons at once.** On a single-session day the today view shows the
   per-session "Zapisz i zamknij dzień" button, the "Zapisz bez zamykania dnia" link, AND
   the gold "Zamknij dzień" banner. Confusing.
2. **Duplicate trainer messages.** "Zapisz i zamknij dzień" makes two client calls:
   `POST /api/sessions` (enqueues `session_review`) then `POST /api/day/close` (enqueues
   `close_day`). Both job prompts end with `proactive_chat_message`, so the user gets two
   near-identical chat messages ~35 s apart. Confirmed in `agent_jobs` for 2026-06-11
   20:25 local: jobs created 68 ms apart, messages at 20:25:49 and 20:26:23.
3. **History lies about skipped training.** The combined CTA unconditionally finalizes the
   item as `status='done'` with the prefilled sets as `actual`. The user's note ("nie
   trenowałem") reaches the LLM only as text — no tool can mark items `skipped` or correct
   `actual`, so the calendar shows WYKONANE with all sets for a day with no training.
4. **Closed day is a dead end.** Today view for a done item renders only "Zapisano."; the
   calendar popover renders only `planned` data; no day-level trainer commentary is stored
   anywhere (the chat message is the only artifact).
5. **No processing feedback.** Nothing in chat (or today, after navigating away) indicates
   a background job is producing trainer feedback. Proactive messages appear only after a
   manual reload.
6. **No chat timestamps.** Messages render without any time information.

## Design

### 1. One close-day CTA on the today view

- Extract the gold banner shell (amber border, ★ title, subtitle) into a shared
  `CloseDayBanner` presentational component.
- **Single planned session:** do not render `CloseDayCard`. The `SessionLogger` footer
  becomes a `CloseDayBanner` containing the primary "Zapisz i zamknij dzień" button and
  the quiet "Zapisz bez zamykania dnia" link.
- **Multiple sessions:** banner at the bottom as today; per-session buttons are plain
  "Zapisz sesję".
- **Day already closed:** no close CTA at all (§3).

### 2. Day-close pipeline (server)

- **Combined close moves server-side.** `POST /api/sessions` accepts `closeDay: boolean`.
  When true: finalize the session, do NOT enqueue `session_review`, enqueue `close_day`
  in the same request, return its `job_id`. The client makes one call instead of two.
  Standalone saves keep their `session_review`.
- **Idempotency guard.** Both `/api/day/close` and the combined path refuse to enqueue
  when a `close_day` job for the same (goal, date) is already `pending`/`running`; they
  return the existing job id.
- **Reconcile tool.** New tool `update_past_session` (contexts: `close_day`,
  `session_review`, `chat`): set a past plan item's `status` (`done` | `skipped`) and
  optionally replace `actual` (zod-validated `ActualPayload`). Audited in `agent_audit`.
  The close_day prompt gains an explicit step: reconcile each item's status/actual with
  what the user reported — if nothing was done, mark items skipped and clear fabricated
  sets.
- **Day summary.** New table `day_summaries (id, user_id, goal_id, date, content,
  created_at)` with unique `(goal_id, date)` (upsert). New tool `write_day_summary`
  (context: `close_day`), required by the prompt before the proactive message.

### 3. Closed-day read-only view

- **Today view, day closed** (a `day_summaries` row exists for today): render sessions
  read-only from `actual` (sets, skipped exercises marked "pominięte", felt/duration/
  note) plus a "Komentarz trenera" card with the day-summary markdown. No loggers, no
  close CTAs.
- **Calendar (`PlanDayDrawer` / `PlanItemReadonly`):** pass `actual` through for
  done/skipped items and render what actually happened (or "pominięte — nie trenowano");
  show the day summary at the top of the drawer when present.

### 4. "Trainer is working" indicator + live proactive messages

- `GET /api/jobs/running` returns the user's `pending`/`running` jobs (id + type).
- Client hook `useRunningJobs` polls every ~5 s while the tab is visible. No new SSE.
- **Chat:** while a `session_review`/`close_day` job runs, show a "Trener pracuje..."
  pill (same style as "Myślę..."). When the running set becomes empty, refresh messages
  so the proactive message appears without manual reload.
- **Today:** after triggering close, show the same indicator with "Pokaż przebieg"
  (existing drawer); on completion, refresh into the read-only closed view.

### 5. Chat timestamps

- Select `createdAt` in `chat/page.tsx`; `ChatItem` gains `createdAt?: string` (ISO).
  Live-streamed messages are stamped client-side on receipt.
- Render a date divider when the calendar day changes ("Czwartek, 12 czerwca", via
  next-intl, Europe/Warsaw) plus a muted `HH:MM` label on each bubble.

## Out of scope

- Multi-session close orchestration changes beyond the above.
- Push/SSE infrastructure for proactive messages (polling is enough for n=1).
- Backfilling historical days with summaries or corrected `actual`.

## Testing

- Unit: combined close enqueues `close_day` only; idempotency guard returns existing job;
  `update_past_session` validation + audit; `write_day_summary` upsert; timestamp/date-
  divider rendering; banner visibility (single vs multi vs closed day).
- E2E: single-session day shows exactly one close CTA; after mock close, today shows the
  read-only view with summary; chat shows timestamps. Extend `gemini-mock.ts` so mock
  close_day calls `write_day_summary` + `update_past_session`.
