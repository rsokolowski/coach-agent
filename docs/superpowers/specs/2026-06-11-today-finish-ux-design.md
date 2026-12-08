# /today finish-flow overhaul — design

Date: 2026-06-11. Covers second-playtest feedback items 5–7
(`docs/superpowers/feedback/2026-06-11-second-playtest.md`): the confusing
"Zapisz sesję" + "Zamknij dzień" two-step, the invisible RPE prescription, and
per-exercise logging granularity. Optimized for the dominant real-world case:
**one session per day, logged right after training**.

## Decisions (user-confirmed)

1. Plan item = session stays in the backend. The LOGGER becomes granular.
2. Per-exercise progress persists via **server PATCH on the "Gotowe" tap** —
   not localStorage, not keystroke autosave.
3. Finish flow: **combined CTA** — when finalizing the day's only remaining
   planned item, one tap saves the session AND closes the day. No
   "ostatni trening" multi-session language anywhere.
4. RPE: **prefill from `target.rpe`** like every other column (reverses the
   earlier "RPE never prefilled" decision), plus an explanatory tooltip on the
   RPE column header.

## 1. Per-exercise progress with server drafts (item 7)

- Each exercise card in `SessionLogger` gets a **"Gotowe" toggle**. Tapping it
  marks the exercise completed locally and PATCHes the current partial
  `actual` to the server. Untapping re-PATCHes with `completed` removed.
- **New `PATCH /api/sessions`** (same route file as POST): body
  `{ plan_item_id, actual }` validated with `ActualPayloadSchema`. Guards
  identical to POST (auth, active goal, ownership) plus
  `status === 'planned'` — 409 `already_logged` once finalized. Writes
  `actual` + `updatedAt` only. Does NOT change `status`, does NOT enqueue
  `session_review`.
- **Draft restore:** the page passes the item's stored `actual` (if any and
  `status === 'planned'`) into `SessionLogger`. Initial state seeds from the
  draft merged over the planned prefills: exercises present in the draft win
  (their sets, notes, completed flag); exercises absent from the draft keep
  plan-derived defaults. Mood/duration/session-notes restore from the draft's
  top-level fields. Survives tab close and device switch.
- **Schema additions** to `ActualExerciseSchema`
  (`src/server/agent/shapes.ts`, jsonb payload — no DB migration):
  - `completed?: boolean` — the Gotowe state.
  - `notes?: string` — per-exercise notes, entered via a compact input under
    the set rows (collapsed behind a "+ notatka" reveal so cards stay tight).
    Saved by the same PATCH and by the final save; visible to the coach in
    `session_review` / `close_day` payloads.
- Per-SET `notes` stays schema-only (no UI), as today. Session-level
  `user_notes` textarea unchanged.
- Charts read only done items (`from: 'plan_items_done'`), so drafts on
  `planned` items must not pollute metrics — verify the resolver filters on
  `status = 'done'` during implementation and add a regression test if the
  filter is load-bearing.

## 2. Combined finish CTA (item 5)

- `TodayList` already receives all of today's items with statuses. When the
  item being finalized is the **only remaining `planned` item today**, the
  logger's primary button reads **"Zapisz i zamknij dzień"**:
  1. POST `/api/sessions` (unchanged: sets `done`, enqueues `session_review`);
  2. on success, POST `/api/day/close`;
  3. open `CloseDayDrawer` with the returned `job_id`.
  A secondary text link **"Zapisz bez zamykania dnia"** performs only step 1.
- When other planned items remain, the button stays "Zapisz sesję" (no link).
- The standalone `CloseDayCard` stays — it serves multi-session days, deferred
  saves, and rest days — and gains permanent microcopy:
  *"Podsumuje dzień i zaplanuje jutro."*
- **Wiring:** today the page (server component) renders `TodayList` and
  `CloseDayCard` as siblings, and `CloseDayCard` owns the close-day state. A
  thin client wrapper (`TodayClient`) takes over rendering both and owns the
  shared close-day state (`jobId`, `busy`, `error`, drawer visibility) via a
  `useCloseDay` hook; `CloseDayCard` becomes presentational and the combined
  CTA drives the same hook instance, so "close" started from either place
  shows one consistent drawer/error surface.
- **Failure semantics:** the save must succeed before close fires. If close
  fails, the session is already saved — the error renders on the close card
  and the user retries close manually. No rollback, no double-fire (`busy`
  guard as today).

## 3. RPE prefill + tooltip (item 6)

- `initialBlocks` in `SessionLogger.tsx` prefills `rpe` from `target.rpe`
  exactly like reps/weight handle numbers and `{min, max}` ranges. The
  prescribed value (e.g. 8) now shows in the column; the user edits it to
  what the set actually felt like.
- The RPE column header gets a small "?" trigger with a tooltip (tap on
  mobile, hover on desktop): 2–3 sentences in Polish explaining the 1–10
  effort scale and the "8 ≈ two reps left in the tank" anchor. Static string
  in `messages/pl.json`; component from the existing shadcn/Base UI set (add
  the tooltip primitive if not yet generated; must be tap-friendly).

## 4. What does not change

`session_review` and `close_day` job semantics, plan shapes beyond the two
optional fields, `/plan` and `/charts` pages, the spec's day/session model,
the DB schema (payloads are jsonb).

## 5. Testing

- **Unit (route):** PATCH guards — 401, invalid body, no active goal, foreign
  item 404, finalized item 409; success path writes `actual` without touching
  `status` and enqueues nothing. Mock db per project rule 9.
- **Unit (logic):** draft-restore merge (draft wins per exercise, plan
  defaults fill gaps, top-level fields restore), RPE prefill from number and
  range targets, combined-CTA predicate (only-remaining-planned-item).
- **Component:** Gotowe toggle fires PATCH with `completed: true` and current
  payload; "+ notatka" reveal; tooltip renders accessible content; combined
  button label switches by remaining-items state.
- **E2e:** extend the walkthrough — log a draft (Gotowe one exercise, reload,
  state restored), then finalize via "Zapisz i zamknij dzień" and assert the
  drawer opens (mock-driven, `LLM_MOCK=true`).
