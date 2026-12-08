# Comeback / missed-days reconcile — design

Date: 2026-06-12
Status: proposed

## Problem

The app assumes the user closes every training day before bed. Real usage breaks that
assumption, and the failure is silent and compounding.

Concretely, when the user trains (or doesn't) on day N, never closes it, and reopens the
app on day N+3:

1. **Past days vanish.** `/today` queries only `plan_items WHERE planned_date = todayIso`
   (`src/app/(app)/today/page.tsx:18-25`). Days N…N+2 still sit in `plan_items` as
   `status='planned'` (or a never-closed `'done'`) but are not shown or linked anywhere.
2. **Today is often empty too.** Forward planning happens **only at close** — the
   `close_day` job's step 5 calls `add_plan_item` for the next day
   (`src/server/jobs/prompts.ts:87`). No close ⇒ no day ever got planned ⇒ `/today` for
   N+3 is blank. *The missed-days problem and the empty-today problem are the same
   problem*: until the user reconciles, they have neither honest history nor a plan.
3. **History lies / the coach is blind.** Un-reconciled days leave the calendar showing
   `WYKONANE` for days with no training (or nothing at all), and the agent context
   (`src/server/agent/context.ts`) has no section for unclosed days, so any re-planning is
   done with no awareness of the gap.
4. **No recovery path.** Nothing detects the absence, nothing surfaces the orphaned days,
   and the only existing fix (`update_past_session` from chat) requires the user to know
   the tool exists and ask for it by hand.

The `2026-06-12-day-close-ux-design.md` spec explicitly deferred *"backfilling historical
days"* (its Out-of-scope §). This is that deferred work.

## Decisions (settled in brainstorming, do not re-litigate)

- **Coach decides per comeback.** No fixed app rule for re-anchoring missed days. On
  return the agent looks at how long the user was gone and the goal, then chooses:
  resume as-is, deload, or compress. The app does not auto-shift or auto-skip anything.
- **On-open reconcile only.** Purely reactive. No cron, no scheduled auto-close, no
  background absence detection. Surfacing happens when the user opens `/today`.
- **Hand off to chat; coach speaks first.** The reconcile conversation is normal chat.
  The coach opens it (the user does not type first).
- **Any past day with plan items counts.** A past date is "unclosed" if it has
  `plan_items` but no `day_summaries` row — regardless of whether the user logged
  anything. (A single forgotten close last night triggers the same path as a 5-day
  vanish; the coach scales its tone, see §6.)

## Design

### 1. Detection (`listUnclosedDays`)

New query in `src/server/db/queries.ts`:

```
listUnclosedDays(goalId, todayIso) → past plan_items for the goal whose planned_date
  is < todayIso AND have no matching day_summaries row, ordered by date, ordinal.
```

SQL shape: `plan_items pi WHERE pi.goal_id = $goal AND pi.planned_date < $today AND NOT
EXISTS (SELECT 1 FROM day_summaries ds WHERE ds.goal_id = pi.goal_id AND ds.date =
pi.planned_date)`. Returns rows (id, plannedDate, ordinalInDay, type, status, planned,
actual, userNotes). A day with zero plan_items (rest day, never-scheduled) is excluded by
construction. `todayIso` is the user's local date (Europe/Warsaw), computed the same way
the page does (`todayLocalIso()` / `formatLocalTime(now).slice(0,10)` in server context).

Two consumers derive what they need from this one query: the `/today` banner (distinct
date count + earliest date) and the context block (per-day detail).

### 2. On-open banner (`/today`)

- `TodayPage` (`src/app/(app)/today/page.tsx`) additionally runs `listUnclosedDays` and
  passes `{ count, earliestDate }` (distinct unclosed dates) to `TodayClient`.
- When `count > 0`, `TodayClient` renders an **UnclosedDaysBanner** above today's content,
  reusing the existing `CloseDayBanner` shell (`src/ui/today/CloseDayBanner.tsx`).
- **Copy sells the payoff, not guilt.** Title e.g. *"Domknijmy ostatnie dni"*; subtitle
  parameterized by count/earliest date e.g. *"Od {earliestDate} mamy {count} niedomknięte
  dni — opowiedz mi, co się działo, a ułożę plan na dziś."*; action *"Opowiedz trenerowi"*.
  This reframes the banner from a chore into "this is the button that gives you a plan
  again", which matters because today is usually empty in this state (§Problem.2).
- The banner sits above the normal today content; today's own list/close flow is
  unchanged. When today has no items, the banner is effectively the whole screen.
- New strings under the `Today` namespace in `messages/pl.json`.

Tapping the action navigates to `/chat?reconcile=1` and fires the opener (§3).

### 3. Coach-opens hand-off (the one genuinely new mechanism)

A server-initiated agent turn with **no visible user message**, streamed live (the user is
present and watching chat — this is synchronous SSE like normal chat, NOT a background job).

**New route `POST /api/chat/reconcile`** (`runtime = 'nodejs'`, SSE), modeled on
`src/app/api/chat/route.ts`:

1. Auth; resolve `activeGoal`. **Re-run `listUnclosedDays` server-side** — never trust the
   client's `?reconcile=1`. If there are no unclosed days, return an empty stream (the
   banner was stale).
2. **Duplicate-opener guard.** If the most recent chat message for this goal is an
   assistant message with `metadata.kind === 'comeback_opener'` and no user message follows
   it, return without firing — the user already has an unanswered opener (e.g. they
   re-tapped or refreshed).
3. Build a synthetic opener prompt (`buildComebackOpenerPrompt`, new, in
   `src/server/jobs/prompts.ts` alongside the close-day prompt): instructs the coach to
   greet warmly, name the gap with tone scaled to its length, ask what happened, and
   **optionally emit a quick-answer `form`** (§5) — but to **NOT reconcile or re-plan yet**;
   wait for the user's answer.
4. Run `runAgent({ ..., userMessage: <synthetic prompt>, invocationContext: 'chat' })`.
   The `[UNCLOSED_DAYS]` block (§4) is already in the preamble, so the prompt itself stays
   lean. `'chat'` context is correct: `update_past_session` works for past days in chat,
   and `proactive_chat_message` is (correctly) refused — we want a normal streamed reply.
5. **Do not persist the synthetic prompt** as a user message — it is a system instruction,
   not something the user typed. Persist only the streamed assistant opener, `source:
   'chat'`, `metadata.kind = 'comeback_opener'` (+ any `form`). The coach thus appears to
   "speak first", exactly like a proactive message; the chat UI already renders
   assistant-first bubbles.

Client: the banner links to `/chat?reconcile=1`. On mount with that param, `ChatPanel`
fires the reconcile POST once (guarded by a ref) and immediately `router.replace`s to drop
the param, so a later manual refresh of bare `/chat` does nothing. Grounding on the user's
follow-up turns survives via the always-present `[UNCLOSED_DAYS]` block, not via the
(unpersisted) synthetic prompt.

### 4. `[UNCLOSED_DAYS]` context block

New section in `buildPreamble` (`src/server/agent/context.ts`), inside the `activeGoal`
branch (e.g. after `[RECENT_SESSIONS]`). Built from `listUnclosedDays(goalId, todayIso)`
where `todayIso` derives from the builder's `now`:

- Present on **every** chat turn while unclosed days exist (so the coach never plans on top
  of unreconciled history, and any chat — not just the banner path — can surface them).
  It self-clears once every unclosed day has a `day_summaries` row.
- Each listed item carries its **plan_item id**, date+weekday, type, title, status, and a
  brief planned/actual hint — the id is what lets the coach call `update_past_session`
  without guessing.
- **Long-abandonment guard (detail-recent, collapse-old).** Render full per-item detail
  for the most recent `K` unclosed dates (constant, K=5) and collapse older ones to a
  single summary line (count + date range), e.g. *"+ 31 wcześniejszych niezamkniętych dni
  (2026-03-01 → 2026-04-10)"*. Keeps the prompt bounded under a long absence without
  changing the user-facing "any past day" rule.

System-prompt guidance (`src/server/agent/prompts/system.en.md`, new short section):
in a comeback opener, greet + ask, do not fabricate; on the user's answer, reconcile **each**
unclosed day (`update_past_session`, then `write_day_summary` so the banner clears), then
re-plan forward using the coach's judgment (resume / deload / compress via
`add_plan_item` / `update_plan_item` / `delete_plan_item`), then summarize. Scale tone to
the gap length. Do not derail unrelated conversations with the block — surface it when the
user is reconciling, mention once otherwise.

### 5. Quick-answer escape hatch (inside chat, zero new UI)

The opener's turn may end with a ` ```form ``` ` block (existing `StructuredForm`
mechanism — `src/server/agent/form.ts`, `src/ui/chat/StructuredForm.tsx`), tailored by the
coach to the situation:

- **Single unclosed day:** options like *"zrobione jak w planie / nie trenowałem / inaczej
  (napiszę)"*.
- **Multiple unclosed days:** *"nie trenowałem przez te dni / opowiem, co robiłem"*.

One tap clears the boring forgot-to-close case; anyone with a nuanced story ignores the
buttons and types. The submitted answer flows back through the **normal** `POST /api/chat`
path (serialized `Form answers:`), which carries the `[UNCLOSED_DAYS]` block — so the
coach reconciles + re-plans on that turn with no special routing. This delivers the
structured-triage benefit through the chat channel we already chose, with no new screen.

### 6. Reconcile + re-plan (existing tools, one gate relaxed)

The reconcile and re-plan happen on the user's **follow-up** turns through normal
`POST /api/chat` (`invocationContext: 'chat'`). Tools used, all already chat-capable except
one:

- `update_past_session` — mark each unclosed day `done` (corrected `actual`) or `skipped`
  (clears fabricated sets). Already works in chat for past days; refuses today
  (`src/server/agent/tools/update-past-session.ts:93`). **No change.**
- `write_day_summary` — write the per-day coach commentary; **writing it for each
  reconciled day is what makes the banner disappear** (the day now has a `day_summaries`
  row). **Change required:** today it is gated to `close_day` only
  (`src/server/agent/tools/day-summary.ts:26`). Relax to also allow `'chat'`, but **only
  for `date < todayIso`** — symmetric with `update_past_session`'s chat guard, so today's
  close still goes through the close button / `close_day` job. Update the tool description
  accordingly.
- `add_plan_item` / `update_plan_item` / `delete_plan_item` — re-plan forward (incl.
  populating today, which fixes the empty-today symptom). Already chat-capable. **No
  change.**

**No new tools.**

### 7. Surface-area summary

| Piece | New / changed |
| --- | --- |
| `listUnclosedDays` query | new |
| `[UNCLOSED_DAYS]` context block + detail-recent/collapse-old | new |
| `POST /api/chat/reconcile` (coach-opens SSE turn) | new |
| `buildComebackOpenerPrompt` | new |
| UnclosedDaysBanner on `/today` + `pl.json` strings | new (reuses `CloseDayBanner`) |
| `/chat?reconcile=1` client trigger (fire-once + `router.replace`) | new |
| `write_day_summary` context gate relaxed to `chat` for `date < today` | changed |
| System-prompt comeback section | changed |
| Tools (`update_past_session`, plan tools, form mechanism) | reused, unchanged |

## Out of scope

- Cron / scheduled auto-close / background absence detection (decided: on-open only).
- Auto-skipping or auto-re-anchoring missed days by rule (decided: coach decides).
- A capped look-back window that silently drops old days (decided: any past day; the
  context block only *collapses* old days, it never hides them from the banner count).
- Push/SSE notifications for the comeback (the user is present; the opener streams inline).
- A dedicated multi-day "catch-up screen" (decided: hand off to chat).

## Testing

Unit:
- `listUnclosedDays`: returns past dates lacking a summary; excludes dates that have a
  summary; excludes today and future; excludes dates with no plan_items.
- `[UNCLOSED_DAYS]` block: includes item ids; full detail for the recent K, collapsed line
  for older dates; absent when none.
- `write_day_summary` gate: allowed from `chat` for `date < today`; rejected from `chat`
  for today; still allowed from `close_day` for any date.
- `/api/chat/reconcile`: no unclosed days ⇒ empty stream; does **not** persist the
  synthetic prompt as a user message; persists the assistant opener with
  `metadata.kind='comeback_opener'`; duplicate-opener guard returns early when an
  unanswered opener is the latest message.

E2E (`e2e/`, mock LLM):
- Seed a user with a past unclosed day (a `plan_items` row on a past date, no
  `day_summaries`). `/today` shows the UnclosedDaysBanner.
- Tap it ⇒ chat shows the coach opener (mock) with a quick-answer form.
- Submit *"nie trenowałem"* ⇒ mock calls `update_past_session` (skipped) +
  `write_day_summary` for the day (+ `add_plan_item` for today).
- Return to `/today` ⇒ banner gone, today shows the freshly planned items.
- Extend `src/server/llm/gemini-mock.ts` `pickChunks()`: recognize the comeback opener
  prompt (e.g. a phrase like *"wrócił do aplikacji"* / *"niezamknięte dni"*) ⇒ emit an
  opener + form; recognize the *"nie trenowałem"* follow-up ⇒ emit the reconcile tool
  calls, reading the unclosed-day id(s) from the `[UNCLOSED_DAYS]` block in the request
  (same approach the existing `close_day` mock uses to extract its date).
