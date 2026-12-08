# close_day context: chat history + existing-plan awareness, validate-then-adjust

- **Date:** 2026-06-16
- **Status:** Approved (design) — pending implementation plan
- **Area:** `src/server/jobs/handlers/close-day.ts`, `src/server/jobs/prompts.ts`, `src/server/db/queries.ts`, chat-route mapper extraction
- **Related:** main spec §"close_day" (≈ line 535), 2026-06-15 one-session-per-day revision

## Problem

The `close_day` background job runs the same agent loop as chat but with a
deliberately stripped input: `recentMessages: []` and a preamble whose
`[CURRENT_WEEK_PLAN]` lists **titles only** (no exercises). It is therefore
*one-way blind*: it acts on working memory + today's items, can silently
overwrite tomorrow's plan, and only *then* does its proactive message flow back
into chat (chat loads the last 10 messages with no `source` filter, so it sees
proactive messages; close_day does not see chat).

**Observed failure (prod, 2026-06-16, a tester):** during onboarding the
interactive agent created tomorrow's plan (v1, shown to the user at 07:05). The
user then closed the (empty) day; the close_day job — blind to that chat and to
v1's exercises — followed its prompt's "plan tomorrow" step and **regenerated
tomorrow from scratch (v2)**, overwriting v1 via the `add_plan_item` upsert. The
user had been shown v1; the stored plan was v2; nobody told them it changed.

The empty-onboarding-day *trigger* is already mitigated (the close-day card is
hidden on an empty day). This spec fixes the *underlying* blindness so the job
makes sense on a normal day too.

## Goals

1. `close_day` sees recent **chat context**, mirroring what the chat agent sees.
2. `close_day` sees the **existing upcoming plan in full** (not just titles), so
   it knows what is already scheduled.
3. `close_day` **validates** the existing plan against the day's session and the
   chat, and **adjusts only if warranted** — instead of regenerating blind.
4. Any change (or creation) of a day's plan is **signalled** to the user in the
   proactive message.

## Non-goals

- No change to the tool catalog. close_day already has the full chat toolset
  (verified: `loop.ts` passes `geminiTools()` to every caller with no
  per-invocation filtering), including `list_plan_items` (date-range) and
  `get_plan_item`. `proactive_chat_message` stays enforced close_day-only.
- No change to the shared `[CURRENT_WEEK_PLAN]` block (that feeds every chat turn
  — upgrading it to full exercises would raise cost everywhere).
- No change to the empty-day trigger (already handled separately).
- No change to `[UNCLOSED_DAYS]` gating (still chat-only by design).

## Design

### 1. Chat context — mirror chat

In `buildCloseDayAgentInput` (`close-day.ts`), replace `recentMessages: []` with
the **last 10 chat messages** for the user+goal, identical to what the chat route
loads:

- Source the rows via the existing `listRecentChatMessages(userId, goalId, 10)`
  helper (its doc comment: *"for seeding agent context on a server-initiated turn
  that has no incoming user message of its own"* — exactly this case).
- It returns newest-first; reverse to ascending before mapping (as the chat route
  does).
- **No `source` filter** → proactive messages are included, consistent with chat.
- Map rows with the **same mapper the chat route uses**. Extract
  `toAgentRecentMessage` from `src/app/api/chat/route.ts` into a shared module
  (e.g. `src/server/agent/recent-messages.ts`) and call it from both sites, so
  photo-description handling stays identical and can't drift.

The close_day task prompt remains the final `user` turn after this history — same
structure as a normal chat turn.

### 2. Existing-plan awareness — `[UPCOMING_PLAN]` block

`buildCloseDayPrompt` (`prompts.ts`) gains an `[UPCOMING_PLAN]` section rendering
the **full `planned` payload** (blocks / exercises / targets / coach_notes) for
the **next 3 days relative to the closed date** (`date+1 … date+3`):

- Fed by a new query `listPlanItemsInRange(goalId, dateFrom, dateTo)` in
  `queries.ts` (returns rows by `planned_date` asc).
- A date with no plan item renders `(brak)` so the agent can tell "unplanned"
  from "planned".
- This is a *default* for the common case. For deeper lookahead the agent calls
  `list_plan_items(date_from, date_to)` itself (available, date-range tool).

Placement rationale: the close_day prompt already lists *today's* items with full
JSON, so upcoming days belong next to them. This keeps the change close_day-local
and leaves the shared preamble (and chat cost) untouched.

### 3. Behavior — step 5 becomes validate-then-adjust

Rewrite step 5 of `buildCloseDayPrompt` from "generate tomorrow" to:

> *"Jutro może już być zaplanowane — patrz `[UPCOMING_PLAN]`. Najpierw oceń, czy
> istniejący plan nadal ma sens w świetle dzisiejszej sesji (`actual`) i tego, co
> użytkownik napisał na czacie. Jeśli jest OK — zostaw go bez zmian. Jeśli
> dzisiejsze wyniki/uwagi tego wymagają (za trudno/za łatwo, pominięte, kontuzja,
> zmiana grafiku) — popraw go przez `add_plan_item` (zastępuje dzień). Jeśli nic
> nie jest zaplanowane — utwórz plan. Gdy zmienisz lub utworzysz plan, krótko o
> tym wspomnij w wiadomości proaktywnej, żeby użytkownik nie był zaskoczony."*

Key properties:
- **No-op is a valid outcome** — an unchanged, still-sensible plan is left alone.
- **Changes must be justified** by the day's `actual` and/or the chat.
- **Changes are signalled** in the proactive message.

## Data flow

```
POST /api/day/close (or /api/sessions)
  → enqueue close_day { date }
  → runner: buildCloseDayAgentInput
       items        = listPlanItemsForDay(goal, date)              # today (existing)
       upcoming     = listPlanItemsInRange(goal, date+1, date+3)   # NEW
       userMessage  = buildCloseDayPrompt({ date, items, upcoming })# [UPCOMING_PLAN] + step 5
       recentMessages = listRecentChatMessages(user, goal, 10)      # NEW, reversed+mapped
       invocationContext = 'close_day'
  → runAgent(input)  # same loop, same full tool catalog
```

## Edge cases

- **Quiet/empty closed day:** the last-10 window may include prior days' chat —
  acceptable, that's exactly "similar to chat". (Empty-day close is already
  blocked at the UI trigger.)
- **Tomorrow not yet planned:** `[UPCOMING_PLAN]` shows `(brak)`; step 5 says
  "create it".
- **Closing a past date (recover/backfill):** `recentMessages` = recent chat (not
  the past day's); `[UPCOMING_PLAN]` = the days after that past date. Rare;
  acceptable.
- **Token cost:** +≈10 messages +3 days of plan JSON per close. Once/day, under
  the per-user rolling-24h budget cap. Worth it for correctness.

## Testing

- `buildCloseDayPrompt`: renders `[UPCOMING_PLAN]` with full JSON for planned
  days and `(brak)` for unplanned; step-5 validate/adjust wording present.
- `buildCloseDayAgentInput`: `recentMessages` populated from chat history (mock
  the query), proactive messages included, ascending order; `upcoming` fetched
  for `date+1…date+3`.
- `listPlanItemsInRange`: returns the correct window, sorted asc.
- Shared `toAgentRecentMessage`: unchanged behavior after extraction (existing
  chat-route coverage continues to pass).

## Main-spec update

Update the close_day description (≈ line 535) from "generate tomorrow" to
"validate the existing upcoming plan against the day's session and chat, adjust
only if warranted, and signal any change", and note that close_day now seeds
recent chat context. Add a dated changelog entry referencing this spec and the
tester divergence that motivated it.
