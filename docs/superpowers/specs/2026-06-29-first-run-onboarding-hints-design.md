# First-run onboarding hints — design

**Date:** 2026-06-29
**Status:** approved, implementing

A single just-in-time onboarding layer for a brand-new user — no tour, no welcome
wizard, no blocking modal. Each hint fires **once**, triggered deterministically by the
server from state it can already derive, delivered by **UI** (never coach prose). The coach
is not asked to mention navigation or mechanics.

## Why

A new user lands in `/chat` (the only reachable surface pre-goal — the other three tabs
bounce back via `requireOnboarded`), onboards conversationally, gets a plan… and then
nothing teaches the transition from "chatting with the coach" to "using the daily app."
The single worst spot in the funnel: the onboarding prompt usually produces a plan that
**starts tomorrow, not today** (`system.en.md:299` — "typically just the next day or two";
`today/page.tsx:27` loads only `plannedDate = today`), so the user pours their heart into a
goal, gets a plan, opens `/today`, and reads **"Na dziś nic nie zaplanowano."** The aha
moment collapses into a dead end.

Research (NN/g, Appcues, Reforge, et al.) is decisive: contextual/just-in-time onboarding
beats upfront tours (one cited comparison: ~72% vs ~19% engagement; tour completion is a
vanity metric), one primary action per moment, users read ~28% of words (assume only the
first ~5 are seen). The product owner's priors — just-in-time over tours, don't overload,
users don't read — are all validated.

### Validated: "users need each hint once"

Every non-obvious interaction is *learn-once* (logging autosave, "Zamknij dzień") or
*discover-once* (rest timer, ask-coach) — none needs persistent/repeated help, so a
permanent help center is over-engineering for n=1. Two caveats shaped the design: the
load-bearing mechanics are **high-stakes on first encounter** (close-day fires a job), and
the chat→Dziś handoff is the one moment with no "second time" to learn on. Hence the gate is
**"show until the user has done it once, then never again"** (behavior-completion), not
"show N times" — stronger, still one-and-done, and survives a missed glance.

## Core principle

**Deterministic trigger, deterministic delivery, behavior-gated, zero schema.**

- The **server** decides *when* each hint is relevant, from facts it already has (did this
  goal just get its first plan; has the user ever logged a set; has the user ever closed a
  day). The coach never *decides* to hint.
- **UI** renders every hint. The coach delivers no navigation or mechanics instructions —
  the handoff target is *dynamic* (Dziś vs Nadchodzące vs the plan tab), so prose like
  "wejdź w Dziś" would be wrong when the plan starts Thursday. A server-stamped card knows
  the real state and links to the right place.
- Each hint gates on **derivable behavior**, so it needs **no new `user_state` flag and no
  migration**. A hint that still matters survives a missed glance, then vanishes the moment
  the behavior happens.

The five hints: **A** plan-ready handoff card, **B** `/today` adaptive landing, **C** chat
chips that send on tap, **D** autosave reassurance, **E** close-day explainer. Discovery
nudges (rest timer, ask-coach) are intentionally **out of scope** (lowest-value, easiest to
overdo — see YAGNI).

---

## Part 1 — Make the aha-landing real

### B — `/today` adaptive landing (highest leverage)

A priority cascade for the screen. The **bottom-nav label stays "Dziś"** (muscle memory);
only the screen content/header adapts.

1. **Training or rest today** (≥1 `plan_item` for `today`) → today's existing logging UI
   (`TodayList` / `SessionLogger` / close-day). **Unchanged.** An intentional `type:'rest'`
   item today renders its rest card here — it is case 1, **not** Nadchodzące.
2. **Nothing today, but an upcoming training day exists** → **"Nadchodzące"** mode: render
   that next non-rest day **read-only**, with a banner. Resolve its exercise videos so the
   user can preview movements. This proves the plan is real, sets the expectation, and
   teaches where training lives.
3. **No upcoming training at all** (plan exhausted / no plan) → the
   `ux/rest-day-and-form-footer` branch's chat-CTA empty state (`TodayList` empty branch →
   `/chat?prefill=...`), now correctly a **fallback**, not the default render.

**Data layer.** Add a query helper to `src/server/db/queries.ts`:

```ts
// earliest planned training day strictly after `afterIso`, skipping rest days
getNextTrainingDay(goalId: string, afterIso: string): Promise<PlanItemRow | null>
// SELECT * FROM plan_items
//  WHERE goal_id = $goalId AND planned_date > $afterIso AND type <> 'rest'
//  ORDER BY planned_date ASC LIMIT 1
```

(One `plan_item` per `(goal, date)`, per the rest-day spec — so a single row identifies the
day.)

**Page.** `src/app/(app)/today/page.tsx`: when `items.length === 0`, also fetch
`getNextTrainingDay(selectedGoalId, todayIso)`; if present, resolve its videos and pass it
to the client as `upcoming`. (Keep the existing today-items query; the look-ahead only runs
when today is empty.)

**Client.** `src/ui/today/TodayClient.tsx` branches:
- today items present → existing render (`TodayList`, banners, etc.);
- else `upcoming` present → a new **`src/ui/today/UpcomingView.tsx`** (`'use client'`):
  - a banner at the top — Polish full weekday + relative phrasing, e.g.
    **"Najbliższy trening: czwartek · za 3 dni"** (`jutro` / `pojutrze` / `za N dni` /
    `w <dzień>`; weekday via `Intl.DateTimeFormat('pl-PL', { weekday: 'long' })`);
  - the day rendered **read-only** by reusing the `/plan` read-only plan-item renderer
    (the component `PlanDayDrawer` uses — locate the exact symbol, e.g.
    `PlanItemReadonly`; if it isn't cleanly reusable, extract the read-only view from
    `PlanItemCard`). No logger, no close-day, no edit affordances.
  - exercise videos passed through (resolved server-side) so the toggle works.
- else → existing empty-state fallback (case 3).

The unclosed-days / comeback banners (`UnclosedDaysBanner`) still take precedence where they
apply today — Nadchodzące is only for a clean empty-today with a future training day.

### A — Plan-ready handoff card

Reuses the existing `metadata.cta` mechanism (**server stamps the anchor; the client renders
the control** — established by the `2026-06-22-ux-progressive-disclosure` spec).

- **Type.** Extend the chat-message `metadata.cta` union with `'plan_ready'` (wherever the
  `'install_pwa' | 'enable_notifications'` union is declared).
- **Trigger (server anchor).** Count the active goal's `plan_items` **before** and **after**
  the agent run (add `countPlanItems(goalId): Promise<number>` to `queries.ts`). If it went
  **`0 → >0`** (the goal's first plan ever was just created this turn), stamp the persisted
  assistant recap message with `metadata.cta = 'plan_ready'`. Fires once naturally — only on
  first plan creation. No flag needed. **Two persist paths:** the stamp must be added in
  **both** `src/app/api/chat/route.ts` (off-path, `DURABLE_CHAT_TURNS=false`) **and** the
  durable job handler `src/server/jobs/handlers/chat-turn.ts` (on-path — prod runs durable
  turns), since the assistant message is persisted in whichever path runs. Extending the
  `metadata.cta` union with `'plan_ready'` touches ~6 type sites: `src/server/agent/types.ts`
  (canonical jsonb shape), `src/ui/chat/CtaCard.tsx` (`CtaKind`), `src/ui/chat/historyItems.ts`,
  `src/ui/chat/chatClient.ts` (the `final`-event shape, the `ChatItem` shape, **and** the
  runtime narrowing guard that drops unknown `cta` values), plus the local `let cta:` types in
  `route.ts` and `chat-turn.ts`.
- **Render (client control).** A new branch in `src/ui/chat/CtaCard.tsx`: title "Twój plan
  jest gotowy", one short line, primary button **"Zobacz plan"** → `next/link` to `/today`
  (which now lands on Dziś or Nadchodzące correctly via B). **No capability gate** (unlike
  install/notifications — it always renders when stamped). Optional quiet dismiss.
- **Poller.** `GET /api/chat/proactive` already returns `metadata` (per the progressive-
  disclosure spec), so a card stamped on a proactive message renders on arrival; history
  reads already surface `metadata`. Confirm `plan_ready` rides the same path.
- **Prompt (negative constraint).** Add one line to `system.en.md` onboarding section: the
  coach should **not** give navigation instructions ("open Dziś", "go to the plan tab") —
  the UI handles that. Keep the warm plan-delivery prose; just drop the nav directions.

---

## Part 2 — Teach the non-obvious mechanics

### C — Chat chips send on tap

`src/ui/chat/ChatPanel.tsx` welcome card (the `items.length === 0 && !hasActiveGoal`
branch): the four example-goal chips currently `onClick={() => setDraft(t(k))}` (prefill
only). Change to **submit the chip text immediately** as the first user message (call the
same send path the composer uses). Zero typing → fastest path to value. Keep the four
existing `exampleGoal{1..4}` strings.

### D — Autosave reassurance

One muted, single-line inline hint in the logger (`src/ui/today/SessionLogger.tsx`) —
**"Zmiany zapisują się automatycznie"** — shown only while the user has **never logged a
set** (`hasEverLoggedSet === false`). It vanishes permanently the moment they log their
first set (behavior-gated). Visually a quiet hint, distinct from controls.

### E — Close-day explainer

One muted, single-line hint next to the "Zamknij dzień" action — what it does, e.g.
**"Zamknięcie dnia podsumuje trening i przygotuje kolejny"** — shown while the user has
**never closed a day** (`hasEverClosedDay === false`). It renders next to the close button
inside `SessionLogger`, so it only appears on a loggable training day anyway; vanishes after
the first close. (Gating purely on `hasEverClosedDay` keeps it server-driven — no client
"logged ≥1 set this session" condition.)

**D & E data.** `today/page.tsx` computes two booleans from small count queries (add to
`queries.ts`). Gate **per-user, across all goals** (a returning user starting a second goal
already knows these mechanics — don't re-teach): `hasEverLoggedSet(userId)` (derive from
existing logged-session data — any `plan_item.actual` with logged blocks across the user's
goals, or any session row) and `hasEverClosedDay(userId)` (any `day_summaries` row / closed
session across the user's goals). Pass both through `TodayClient` to `SessionLogger`. No
schema.

---

## Data model

**None.** No migrations, no new columns, no "already hinted" table. Every gate is derived
from existing tables (`plan_items`, `day_summaries`/sessions) or is message-anchored
(`metadata.cta`, additive within the existing jsonb).

## i18n

All new strings in `messages/pl.json`, no hardcoded Polish in components:
- `Today`: Nadchodzące banner pieces (`upcomingLabel`, relative-day phrasings or an ICU
  `select`), read-only framing; D & E hint lines (`autosaveHint`, `closeDayHint`).
- `Cta`: `planReadyTitle`, `planReadyBody`, `planReadyCta` ("Zobacz plan"). Reuse existing
  `Cta` namespace shape.

## Testing

- **Unit:**
  - `getNextTrainingDay` — returns the earliest future non-rest day; skips rest days; null
    when none.
  - `/today` cascade (`TodayClient`/page render): training-today → logger; rest-today →
    rest card (**not** Nadchodzące); empty-today + future training → `UpcomingView` + banner
    (read-only, no logger/close-day); empty-today + no future training → fallback CTA card.
  - `'plan_ready'` stamping — set only when plan items go `0 → >0` for the goal this turn;
    not on later `add_plan_item` calls, not when a plan already existed.
  - `CtaCard` `plan_ready` branch renders the "Zobacz plan" link; always renders when
    stamped (no capability gate).
  - `ChatPanel` chips **send** on tap (append a user message), not just prefill the draft.
  - D/E gating — `autosaveHint` only when `!hasEverLoggedSet`; `closeDayHint` only when
    logged-today `&& !hasEverClosedDay`.
- **e2e (`e2e/walkthrough.spec.ts`, mock LLM):**
  - Fresh user → states a goal → mock produces a plan that starts in the **future** →
    `/today` shows **Nadchodzące** with the banner (not the dead-end empty string), and is
    read-only. (Extend the mock so the onboarding/plan keyword path can write a
    future-dated `add_plan_item` — see CLAUDE.md e2e notes; seed via a dev route if the mock
    can't.)
  - The plan-ready CTA card appears in chat after first plan creation and "Zobacz plan"
    navigates to `/today`.
  - Keep `chatSendButton`'s ancestry selector working.
- A's prompt negative-constraint and the coach's plan prose are **not** asserted (LLM
  behavior); the card is what's tested.

## Out of scope (YAGNI)

Discovery nudges (rest-timer / ask-coach / video / photo coach-marks); any coach-prompt-
driven hint delivery (rejected — UI owns delivery; the coach never mentions nav/mechanics);
a generic per-user hint-state / feature-flags table (behavior-gating needs none); editing or
note-taking on a future Nadchodzące day (read-only only); a "?" help center; onboarding
analytics/instrumentation; changing the conversational onboarding flow itself (covered by the
separate onboarding-friction work).

## Dependencies & build order

**Depends on `ux/rest-day-and-form-footer` being merged to main** — B's case-3 fallback *is*
that branch's new `TodayList` empty-state CTA, and B builds directly on the current
`today/page.tsx` / `TodayClient` / `TodayList` shape. Start after the merge, on a new branch.

1. **Wave 1 (parallel, low overlap):**
   - **B** — `queries.ts` (`getNextTrainingDay`), `today/page.tsx`, `TodayClient.tsx`, new
     `UpcomingView.tsx`, `messages/pl.json` `Today`, unit tests.
   - **A** — `metadata.cta` type, `route.ts` (`countPlanItems` + stamp), `CtaCard.tsx`
     branch, `system.en.md` negative line, `messages/pl.json` `Cta`, unit tests.
   - **C** — `ChatPanel.tsx` chip-send, unit test.
2. **Wave 2 (after B — shares `today/page.tsx` + `TodayClient` + `pl.json` `Today`):**
   - **D + E** — `queries.ts` (`hasEverLoggedSet`, `hasEverClosedDay`), `today/page.tsx`
     props, `TodayClient` → `SessionLogger`, `messages/pl.json`, unit tests.
3. Full gate (`pnpm exec tsc --noEmit`, `pnpm test`, `pnpm lint`), then `pnpm test:e2e`,
   then `/code-review`.
