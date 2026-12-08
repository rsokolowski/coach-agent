# Rest-day clarity + pinned form action — UX design

**Date:** 2026-06-29
**Status:** done (branch `ux/rest-day-and-form-footer`)

Two independent UX fixes, bundled because both came from the same review of day-to-day
use. They share no code.

## Problem

1. **Empty `/today` is indistinguishable from an intentional rest day.** A day "exists"
   in the plan only as `plan_items` rows (one per `(goal, date)`; no separate per-day
   record). When the coach reschedules a day's training elsewhere it deletes today's
   item, leaving zero rows. `/today` then shows the same dead-end string for every
   zero-item case — "Nie masz dzisiaj nic w planie. Pogadaj z trenerem na czacie." — even
   when the coach *intentionally* left today free. The user reads "the coach forgot."

2. **Two competing "Wyślij" buttons when a form is shown.** The agent's structured form
   renders inline in the scrolling thread (`ChatThread.tsx:96`) with its own
   "Wyślij odpowiedzi" submit button at the bottom of the form card
   (`StructuredForm.tsx:128`, plain styling, `self-end`). The chat composer's circular
   "Wyślij" (Send icon) is pinned at the bottom. They share the "Wyślij" substring, the
   form button isn't visually distinct, and it gets buried mid-scroll between the form
   and the composer.

## Non-goals

- No schema change. An intentional rest day is the **existing `type:'rest'` plan item**
  (`planned.blocks: []`), which already renders as a real card. There is no `plan_days`
  table and we are not adding one.
- No UI inference of "rest vs un-planned" from surrounding days (explicitly rejected — it
  can't reliably tell "intentional rest" from "coach hasn't planned today yet").
- No change to historical/already-answered forms.
- No change to durable-turns / composer-lock logic beyond *which* footer renders.

## Part A — rest day vs empty day

### A1. Agent marks rest explicitly (prompt only)

The fix for the actual cause is behavioral: make the coach record intent.

- `src/server/agent/prompts/system.en.md`: add a rule in the planning section — when a
  day is meant to be **off** (rest, deload, or because training was moved to another
  day), leave an explicit `type:'rest'` item on that day; never leave a day the coach has
  decided about with zero items. "Turn today into a rest day" =
  `add_plan_item(date: today, type: 'rest', planned.blocks: [])` (which *replaces* the
  existing item). `delete_plan_item` is for genuine mistakes, **not** for converting a
  training day to a day off.
- `src/server/agent/tools/plan.ts`: reinforce the same intent in the `add_plan_item`,
  `update_plan_item`, and `delete_plan_item` tool **descriptions** (the model reads
  these). No behavior change to the tools themselves.

After A1 a zero-item `/today` honestly means "nothing is planned for today yet"
(onboarding, or a future day the coach hasn't reached), so the "ask the coach" message
becomes *correct* — A2 just makes it actionable instead of a dead end.

### A2. Friendlier empty-state with a chat CTA (UI)

`src/ui/today/TodayList.tsx` (currently `if (items.length === 0) return <p>{t('empty')}</p>`):
replace the bare paragraph with a small centered card — short friendly copy + a primary
button that links to `/chat?prefill=<prompt>`. Chat prefill already works
(`chat/page.tsx:17` reads `searchParams.prefill` → `ChatPanel initialPrefill` → seeds the
draft), so this is just a `next/link`. Suggested prefill: a short Polish question like
"Co robimy dziś?" Keep it one tap to a pre-filled chat.

New `messages/pl.json` `Today` keys (rewrite `empty`, add CTA strings), e.g.:
- `empty` → friendlier, e.g. "Na dziś nic nie zaplanowano."
- `emptyCta` → "Zapytaj trenera o dziś"
- `emptyPrefill` → "Co robimy dziś?" (the prefill text; kept in pl.json so it stays Polish)

### A3. Verify the rest-day card reads clearly

`src/ui/today/PlanItemCard.tsx` (and the `/plan` `PlanItemReadonly`): confirm a
`type:'rest'` item reads obviously as a day off ("Dzień wolny"/odpoczynek). The title is
agent-authored Polish; polish only the type label/icon if it isn't already clear. Minor
copy only — no structural change.

## Part B — pin the form action to the bottom

### B1. Detect the pending form (`ChatPanel.tsx`)

A form is **pending** when the last item in `items` is a non-failed assistant item that
carries `it.form`, and the stream is not busy (`!composerLocked`). After the user answers,
a user item is appended → the assistant-with-form is no longer last → not pending. So
historical/answered forms are never pending, and only one form is ever pending.

### B2. Pinned form footer replaces the composer while pending

Where `<ChatComposer>` renders today (the pinned region below the thread), when a form is
pending render instead a **form footer**:
- a **full-width, primary** "Wyślij odpowiedzi" button — the one obvious action;
- a collapsed **"napisz wiadomość ▾"** toggle that reveals the normal `<ChatComposer>`
  below it, for users who'd rather answer in free text (a free-text send also resolves the
  form — it appends a user item → footer reverts to the plain composer).

The form's *fields* still render inline in the thread (they can be long / contain photo
questions); only the *action* moves to the footer. The background-jobs strip, queued
strip, and busy-reject notice are unaffected.

### B3. Mechanism — `StructuredForm` reports its submit handle when pinned

Smallest-diff option (chosen over lifting all form state into `ChatPanel`, which would mean
a controlled-fields split + prop-drilling and would expose the photo-upload state):

- `StructuredForm` gains a `pinned?: boolean` prop and an `onPinnedChange?` callback.
- When `pinned` is true it **hides its own inline submit button** and reports
  `{ submit, canSubmit, uploading }` upward whenever `canSubmit`/`uploading` change (and
  `null` on unmount / when `pinned` flips false). `submit` is reported as a **stable**
  callback backed by a ref to the latest closure, so it never sends stale answers.
- `ChatThread` passes `pinned` for the pending item (threaded from `ChatPanel`) and
  forwards `onPinnedChange`.
- `ChatPanel` stores the reported handle in state and renders the footer button from it
  (disabled while `!canSubmit || uploading`, exactly like the inline button today).
- Historical forms render with `pinned={false}` → **identical to current behavior**.

### B4. i18n (`messages/pl.json` `Chat`)

- reuse existing `submit` ("Wyślij odpowiedzi") for the footer button;
- add `formWriteInstead` → "napisz wiadomość" (the toggle).

## Testing

- **Unit:**
  - `TodayList` empty state renders the CTA card linking to `/chat?prefill=...` (not the
    bare paragraph) when `items.length === 0`; renders cards otherwise. A `type:'rest'`
    item renders a card (not the empty state).
  - `ChatPanel`/`ChatThread`: pending-form detection (last item is an unanswered assistant
    form → footer + hidden inline button; not pending otherwise) and the report-handle
    wiring (footer button calls the form's submit; disabled until `canSubmit`).
- **e2e (`e2e/walkthrough.spec.ts`):**
  - Empty `/today` for a fresh user shows the CTA card; clicking it lands on `/chat` with
    the input pre-filled.
  - Extend the existing `form` mock-keyword test: when the form arrives, the composer is
    replaced by the full-width "Wyślij odpowiedzi" footer (composer hidden until the
    "napisz wiadomość" toggle); submitting via the footer sends the answers.
  - Keep `chatSendButton`'s ancestry selector working (the "Wyślij" substring still
    matches both buttons — see CLAUDE.md note).
- A1 is prompt-only coach guidance — not asserted by an automated test (LLM behavior).
  The rest-day rendering (A3) is covered by the unit test above.

## Build order

1. **Wave 1 (parallel, no file overlap):**
   - A1: `system.en.md` + `plan.ts` tool descriptions.
   - B (whole): `ChatPanel.tsx`, `ChatThread.tsx`, `StructuredForm.tsx`,
     `messages/pl.json` `Chat`, unit + e2e.
2. **Wave 2 (after B — shares `pl.json` + `walkthrough.spec.ts`):**
   - A2 + A3: `TodayList.tsx`, `PlanItemCard.tsx` (verify), `messages/pl.json` `Today`,
     unit + e2e.
3. Full gate (`pnpm exec tsc --noEmit`, `pnpm test`, `pnpm lint`), then `pnpm test:e2e`,
   then `/code-review`.
