# Multi-Goal Support — sequential goals, lifecycle, switching, and cross-goal knowledge

Status: design (pre-implementation)
Date: 2026-06-19
Author: project author (with Claude collaboration)

## 1. Overview

Today the app is single-active-goal in practice but already single-active-goal *by schema*: the `goals` table carries a `status` enum (`active | paused | archived | completed`) and a partial unique index enforcing **at most one `active` goal per user**, and the data model already splits **goal-scoped** state (workbook, plan, charts, day summaries, chat) from **user-scoped** state (`user_profile`, KB notes, photos). The master spec (`2026-05-20-fitness-ai-design.md` §2) explicitly anticipated this: *"Single active goal per user at a time. Other goals can exist as paused/archived/completed."*

What was never built is the **lifecycle around that model**: the only goal tool is `create_goal` (it pause-and-replaces the active goal with a fresh empty one). There is no way to *complete*, *resume*, or *switch between* goals; no query that *lists* a user's goals; no UI that shows or selects a goal (the active goal name appears nowhere in the chrome); and no design for how knowledge flows *across* goals.

This has produced two concrete pains:

1. **"No close-goal tool."** The coach has wanted to mark a goal achieved and had no verb for it.
2. **Chat messages stranding off a goal.** Pre-goal chat is stored with `goal_id = NULL` and adopted into the goal on `create_goal`; the goal-scoped read (`activeGoalId ? eq(goal_id) : isNull(goal_id)`) is a *derived fallback re-implemented in 4+ read sites*, and that fragility is the root of the "messages not attached to goal" reports.

This spec designs **sequential multi-goal**: one active goal at a time, the ability to start new goals and return to old ones, and a deliberate cross-goal knowledge boundary — *without* concurrent active goals (still v2+ per the master spec).

### Guiding principles (set during design)

- **The coach annotates; the user selects.** Completion is *detected and celebrated* by the trainer from logged activity. Choosing which goal is active is *always an explicit user action* (it swaps the whole app — chat, plan, charts, today).
- **Transitions feel natural, not like a state machine.** The user never operates states directly. The coach narrates ("chyba masz to!", "wróćmy do tego celu?"); the UI *reflects* the resulting states.
- **Maximize shared *user* knowledge; minimize *other-goal* burden** on the active trainer. Durable facts about the athlete follow them everywhere; a goal's tactical narrative stays scoped to that goal.
- **Reuse existing infrastructure.** Resume reuses the comeback-gap reconcile flow; distillation rides `close_day`; the dossier rides `user_profile`. Minimal new surface.

## 2. Goals and scope

### In scope
- A clean **goal lifecycle**: `active` (exactly one) / `paused` (implicit — every non-active goal) + `completed_at` as an orthogonal, trainer-set milestone.
- **`complete_goal`** coach tool (the missing "close-goal" verb) — celebrates, does not deactivate.
- **Starting a new goal** via an explicit "Nowy cel" action that opens an empty-workspace **draft**, modeled as a first-class `goals` row (`status='draft'`).
- **Switching / resuming** to an existing goal via a **header dropdown**, with the resume recalibration reusing the existing unclosed-days reconcile flow.
- A persisted **`selected_goal_id`** pointer (the single source of truth for "what the user is viewing"), distinct from the status-based "active goal."
- **Cross-goal knowledge** as three layers: a structured paused-goal index in context, a distilled athlete dossier in `user_profile`, and an on-demand `read_past_goal` tool.
- `close_day` gains: durable-fact promotion, dossier curation, `outcome`-line refresh, and **completion detection**.

### Deferred (YAGNI for this iteration)
- **`archived`** state (explicit "hide from my list" cleanup). Recency ordering already buries cold goals; can add later as a pure UI/query filter.
- **Dedicated goals screen** with richer per-goal analytics. The header dropdown covers v1; the screen is additive.
- **Concurrent active goals + cross-goal load reconciliation** — remains v2+ per the master spec.

### Non-goals
- Resurrecting a stale plan on resume. Resume carries *history* (workbook, charts, sessions) but the near-term plan is always rebuilt from current fitness via reconcile.
- Read-only "peeking" at a goal without selecting it. Selecting a goal *is* activating it.

## 3. Lifecycle and states

```
status ∈ { active, paused, draft }      (+ archived, deferred)
completed_at: timestamptz | null        (orthogonal milestone)
```

| State | Meaning | Set by | In switcher? | Resumable? |
|---|---|---|---|---|
| **active** | the one selected, in-progress goal | user selection (or establish) | yes — pinned top | — |
| **paused** | every non-active, non-draft goal; "staleness" is *emergent from recency*, never a state someone sets | side-effect of another goal becoming active | yes — ordered by `last_activity_at` desc | yes (carries history, rebuilds plan) |
| **draft** | a not-yet-established new goal being authored in chat | "Nowy cel" / first onboarding | **no** | n/a (becomes active on establish, deleted on abandon) |
| **`completed_at` set** | the trainer detected the goal was achieved | `complete_goal` / `close_day` | shown with a ✓ marker; grouped "done" | yes (usually as a new progression) |

Key decisions:

- **Completion is orthogonal, not terminal.** `complete_goal` sets `completed_at` and celebrates; it does **not** change `status`. A goal can be `active` + `completed_at` ("hit it, still training it") or `paused` + `completed_at` ("hit it, moved on"). Nothing abrupt happens — the conversation stays in-app. *This refines the master spec's enum: the `status='completed'` value is abandoned in favor of `completed_at`. Update the master spec §6 comment accordingly.*
- **"Paused" is not an action.** There is no "pause" button. A goal becomes paused only because another became active. The "abandoned" concept from early brainstorming is dropped entirely — a long-untouched paused goal simply sinks in the recency-ordered list.
- **`draft` is transient and disposable** (see §5).

## 4. "Active goal" vs "selected goal" — the `selected_goal_id` pointer

The app has two distinct notions that are equal *almost* always and diverge *exactly during drafting*:

- **Active goal** — a *lifecycle* fact: the `status='active'` row. `getActiveGoal(userId)` (unchanged). Drives the gate ("onboarded ⇔ you have an active goal"), `close_day`, and switch/establish mechanics.
- **Selected goal** — a *UI* fact: what the user is currently *viewing*. Can be the active goal **or a draft**. While drafting, the real active goal A stays `status='active'` (so abandoning restores it) but the user is looking at draft D.

If views resolved through `getActiveGoal`, another device would open A's workspace mid-draft instead of D — and re-implementing a "draft-if-exists-else-active" rule across every read site would repeat the exact scattered-fallback fragility behind the current chat-attachment bug.

**Decision: one explicit, persisted pointer.**

- `selected_goal_id` (FK → `goals`, `ON DELETE SET NULL`) — points at a real goal *or* a draft.
- **One resolver, `getSelectedGoal(userId)`**, replaces direct `getActiveGoal()` calls in every **view** path: the page loaders (`today`, `plan`, `charts`, `workbook`), the chat read, and the agent context builder. A `NULL` pointer falls back to `getActiveGoal()`.
- Set on exactly four actions: **select a goal** (→ that goal, flip its status to active), **Nowy cel** (→ the new draft), **abandon** (→ the prior active goal), **establish** (→ stays on the now-active former draft).

Storage: a typed `selected_goal_id` column. Candidate homes — a column on `user_profile` (1:1 with user, but the row may not exist yet at first touch → upsert) vs. a small dedicated `user_state(user_id PK, selected_goal_id)` table. **Decided in the implementation plan**; either way it is a typed FK with `ON DELETE SET NULL`, not a jsonb key (we want referential integrity so deleting a draft can't dangle the pointer). NextAuth owns `users`, so we avoid adding columns there.

## 5. The new-goal draft (modeled as a `goals` row)

**"Nowy cel" creates a real `goals` row with `status='draft'`** rather than relying on `NULL goal_id` chat. This retires the NULL-limbo bug class.

- **Chat attaches to the draft's id from message one.** There is **no `NULL goal_id` state** anymore — including first-ever onboarding (the chat route, finding no selected goal, creates a draft and selects it; subsequent new goals come from the explicit button). The two entry points converge on "create a draft row + point `selected_goal_id` at it."
- **The draft is an empty workspace.** It has no plan items / charts / workbook yet, so `today`/`plan`/`charts`/`workbook` (scoped to the selected goal) render empty — *you feel like you're already in the goal you're creating.* `goal_profile` and `goal_workbook` are seeded only at establish, not at draft creation.
- **Establish** (`create_goal`, see §6): flips the draft `draft → active`, the prior active goal `active → paused`, seeds `goal_profile` + empty `goal_workbook`, sets name/target. Chat is *already* on the draft's id, so **there is no "adoption" step and nothing to strand.** No abrupt view switch — the workspace you were in just fills in.
- **Abandon** = explicitly selecting another (real) goal while a draft is selected → **delete the draft row and its chat messages** (`chat_messages.goal_id` is *not* an FK, so the draft's chat is deleted explicitly, not by cascade) and point `selected_goal_id` at the chosen goal. Next "Nowy cel" starts fresh.
- **Persistence:** the draft row lives server-side, so navigating away or switching devices resumes it (the device-switch requirement). Only an explicit select-another-goal discards it; mere navigation does not.
- **At most one draft per user**, enforced by a partial unique index (mirroring the active-goal index). "Nowy cel" while already drafting is a no-op (you stay in the existing draft).

Drafts are excluded from `list_user_goals`, the `[OTHER_GOALS]` context block, and the switcher.

## 6. Tools and actions inventory

Coach tools (agent-callable, registered in `tools/index.ts`, audited):

- **`complete_goal`** *(new)* — sets `completed_at` on the active goal and fires the celebration (proactive message). Does **not** deactivate. Idempotent (re-completing keeps the first timestamp). The coach then *suggests* a next goal but never switches on the user's behalf. This is the "close-goal" verb the coach was missing.
- **`read_past_goal`** *(new)* — given a paused goal (id/name), returns its workbook + a session/chart summary for on-demand deep recall. The "thin-C" — used only when the user explicitly references an old goal. Read-only.
- **`create_goal`** *(changed — now "establish")* — promotes the current draft to active and pauses the prior active goal (atomic transaction), seeds `goal_profile`/`goal_workbook`, sets name/target/`target_date`, points `selected_goal_id` at the new active goal. Replaces the old "insert fresh empty goal + adopt NULL chat" behavior. Guard: requires a draft to exist (the `replace_active` flag is retired — establishing always comes from a draft).

User actions (UI → server action / route, **not** agent tools):

- **Start new goal ("Nowy cel")** — create a `status='draft'` row, set `selected_goal_id` = draft.
- **Select / switch to a goal** — set `selected_goal_id` = goal, flip `status` (selected → active, prior active → paused) in one transaction. If a draft is currently selected, **delete it first** (abandon).
- **(Deferred) Archive** — set `status='archived'` (hide from list).

Queries (`src/server/db/queries.ts`):

- **`getSelectedGoal(userId)`** *(new)* — the view resolver (§4).
- **`listUserGoals(userId)`** *(new)* — for the switcher: active (pinned) + paused/completed grouped, ordered by `last_activity_at` desc, **excluding drafts**.
- **`listOtherGoals(userId, limit)`** *(new)* — top-X non-active, non-draft goals by recency for the `[OTHER_GOALS]` context block.

## 7. Cross-goal knowledge — three layers

The rule: **share *user* facts widely; keep *goal* narrative scoped.** Mechanism (decided: option C — live promotion primary + `close_day` batch safety-net):

| Layer | Where | In every prompt? | Source / maintenance |
|---|---|---|---|
| **Paused-goal index** | new `[OTHER_GOALS]` context block | yes — top-X by recency | **Structured, from the DB** (`goals` + a one-line `goal_profile.data.outcome`). Not distilled prose → cannot hallucinate. `close_day` refreshes the active goal's `outcome` line daily. Cold-tail goals beyond top-X are absent from context but remain in the switcher and reachable via `read_past_goal`. |
| **Athlete dossier** | `user_profile` (rendered as `[USER_PROFILE]`, always in prompt) | yes | **Distilled cross-goal prose.** (a) **Live promotion**: the coach writes durable, goal-independent facts (injuries, equipment, capacity, what protocols work, scheduling reality) to `user_profile` *as it learns them* — system-prompt discipline + the existing `update_user_profile` tool. (b) **`close_day` daily sweep**: promotes durable facts not yet captured + **curates the dossier to a soft cap by rewriting** (never an append log). |
| **`read_past_goal`** | on-demand tool | no | §6 |

`close_day` responsibilities added: durable-fact sweep, dossier curation, active-goal `outcome` refresh, and **completion detection** (notice from logged activity that the milestone was hit → set `completed_at` + celebratory proactive message). No separate transition/distillation job is needed — because `close_day` keeps the `outcome` line and dossier current *daily*, switching away just pauses a goal whose index line is already fresh. (Edge: a goal that never had a `close_day` run falls back to its goal statement for the index line.)

## 8. Data model deltas

Deliberately small — most state already exists.

```sql
-- goals: add recency signal; widen status; add one-draft-per-user guard.
ALTER TABLE goals ADD COLUMN last_activity_at timestamptz;  -- backfill existing rows per §11, then SET DEFAULT now() + NOT NULL
--   status now also takes 'draft' (text column, no migration of type needed).
--   completed_at already exists (was never written) — start writing it.
CREATE UNIQUE INDEX goals_one_draft_per_user ON goals (user_id) WHERE status = 'draft';
--   existing goals_one_active_per_user (status='active') is unaffected by 'draft'.
CREATE INDEX goals_user_lastactivity_idx ON goals (user_id, last_activity_at DESC);

-- selected-goal pointer (location finalized in the plan; shown here on user_profile):
ALTER TABLE user_profile ADD COLUMN selected_goal_id uuid
  REFERENCES goals(id) ON DELETE SET NULL;
```

- `goal_profile.data` gains an **`outcome`** string (jsonb, no migration) — the one-line index summary, refreshed by `close_day`.
- The **athlete dossier** lives inside the existing `user_profile.data` (jsonb `notes` / a structured section) — no migration.
- `chat_messages.goal_id` stays nullable and **has no FK** (unchanged) — so the draft's chat must be deleted *explicitly* on abandon (§5). In the new flow every *persisted* message belongs to a draft or a real goal, so the `IS NULL` read branch only ever matches zero rows — effectively dead, but retained for back-compat and defensive safety.

`last_activity_at` is bumped when a chat message is written to the goal, a session is logged/closed, or `close_day` runs.

## 9. Agent context changes (`context.ts`)

- **View resolution**: `buildPreamble` resolves the goal via **`getSelectedGoal`** instead of `getActiveGoal`. When the selected goal is a draft, the goal-scoped blocks are empty (no plan/sessions/charts/workbook yet) — the agent sees it is mid-onboarding for a new goal.
- **New `[OTHER_GOALS]` block** (only when the user has ≥1 non-active goal): top-X by recency, each line `name — outcome — completed?/ostatnio aktywny <when>`. Sized to stay lean; the cold tail is dropped.
- **`[USER_PROFILE]`** is unchanged structurally but now carries the distilled dossier — the system prompt teaches the active/durable distinction and the "promote durable facts to `user_profile`, keep tactics in the workbook" rule.
- Timestamp discipline (master spec "Time and locale") applies to `[OTHER_GOALS]` lines: include `last_activity_at`/`completed_at` in the `[YYYY-MM-DD HH:MM Wd]` format.

## 10. UI changes

- **Header goal switcher** (`src/app/(app)/layout.tsx`): the selected goal's name becomes a dropdown trigger in the top bar (today it shows a static title and the goal name appears nowhere). The dropdown:
  - **● active** goal pinned at top;
  - **paused** goals by `last_activity_at` desc, each with its one-line `outcome` and "ostatnio aktywny <when>";
  - **✓ completed** group;
  - **"+ Nowy cel"** → starts the draft.
  - `layout.tsx` already resolves the active goal for the unread badge, so wiring is cheap. It will resolve the *selected* goal for the trigger label.
- **Draft mode**: when the selected goal is a draft, all tabs render their existing empty states; chat is the draft conversation. A subtle "Tworzysz nowy cel" cue in the header trigger.
- **Resume**: selecting a paused goal performs the switch; `/today` then renders the existing **`UnclosedDaysBanner`** automatically (every planned day since you left is unclosed), sized to the gap — short gap ⇒ ~no prompt, long gap ⇒ a full "let's catch up." The banner's CTA already routes to `/chat?reconcile=1` (the comeback-gap reconcile flow, `2026-06-12-comeback-gap-reconcile-design.md`). **Enhancement**: have the reconcile flow recognize a *goal-resume* (e.g. a `?reconcile=resume` variant or detecting the long gap) so the coach opens with "wróćmy do tego celu — minęło X, gdzie jesteś teraz?" rather than only "domknijmy dni." No parallel resume UI is built.
- **PWA note**: the install hint and goal switcher both live in app chrome — implement on top of the local PWA work (already on this branch) to avoid header conflicts.

## 11. Migration and back-compat

- Existing users have exactly one `active` goal, no drafts, an empty dossier and empty index — everything works immediately; `[OTHER_GOALS]` simply doesn't render until a second goal exists.
- `last_activity_at` backfills to `greatest(started_at, <latest plan/session/chat activity>)`, or `started_at` if simpler — used only for ordering.
- `selected_goal_id` backfills to each user's current active goal (or stays `NULL` → resolver falls back to `getActiveGoal`).
- No destructive changes. The unused `'completed'` *status* value is simply never written; existing rows (none use it) are unaffected.

## 12. Testing

Unit (host-side, mocked — no real LLM/DB):
- `complete_goal`: sets `completed_at`, idempotent, leaves `status` unchanged, audited.
- `create_goal`/establish: promotes draft → active, pauses prior active, seeds profile+workbook, sets pointer; refuses when no draft exists.
- `read_past_goal`: returns a paused goal's workbook/summary; rejects goals not owned by the user.
- `getSelectedGoal`: draft selected → returns draft; null pointer → falls back to active; dangling pointer (deleted goal) → falls back.
- Draft lifecycle: Nowy cel creates one draft (second is a no-op), abandon deletes the draft and its chat messages explicitly (no FK cascade), establish keeps the chat.
- `listUserGoals`/`listOtherGoals`: ordering by recency, drafts excluded, completed grouping.

e2e (Playwright, mock LLM):
- Header switcher renders groups; switching changes the view.
- New-goal draft: empty workspace, persists across reload, abandon wipes + fresh next time.
- Resume a cold goal → `UnclosedDaysBanner` fires → reconcile.
- Completion celebration surfaces.
- **Gotcha**: per the e2e gemini-mock staleness note, seed multi-goal state via a dev route rather than driving the agent for new mock branches.

## 13. Open items — resolved during implementation

All four open items were settled while building this feature (branch `worktree-multi-goal`). Recorded here as resolutions:

- **`selected_goal_id` storage** *(resolved)*: a dedicated **`user_state(user_id PK, selected_goal_id FK→goals ON DELETE SET NULL, updated_at)`** table — **not** a `user_profile` column. Keeps the pointer off the NextAuth-owned `users` table and off `user_profile` (whose row may not exist at first touch), while giving referential integrity (deleting a draft can't dangle the pointer). §4/§8's "either way" is now decided in favor of the dedicated table.
- **Top-X size for `[OTHER_GOALS]` + dossier soft cap** *(resolved)*: `OTHER_GOALS_LIMIT = 5` (constant in `context.ts`). Dossier soft cap ~300–400 tokens, curated by **rewrite-not-append** (the `close_day` sweep, §7). Both tunable against `llm_calls` if cost warrants.
- **Reconcile-resume signal** *(resolved — explicit, not gap heuristic)*: `switchGoalAction` redirects to `/today?resumed=1`; the resume banner links to `/chat?reconcile=resume`; `ChatPanel` → `streamReconcile` POSTs `{ resume: true }`; the reconcile route builds a dedicated `buildResumeOpenerPrompt`. A `lastActivityAt`-gap heuristic was rejected because `switchToGoal` bumps `last_activity_at` (so the gap would read as zero right after switching) — the signal must be carried explicitly through the redirect chain.
- **`last_activity_at` write sites** *(resolved — exact set)*: the chat-message write (chat route), `switchToGoal` and `create_goal` (on activation), and `close_day` (via the trainer). Plus the one-time migration backfill (§11). Session-close does **not** write it directly — it rides the close-day path.

## 14. Build sequence (rough)

1. Schema deltas + `getSelectedGoal`/`listUserGoals`/`listOtherGoals` + view-path rewiring (no behavior change for single-goal users).
2. Draft model: Nowy cel / abandon / establish (rework `create_goal`); chat attaches to draft id; first-onboarding draft bootstrap.
3. Header switcher UI + draft empty-workspace + resume → reconcile enhancement.
4. `complete_goal` + completion detection in `close_day`.
5. Cross-goal knowledge: `[OTHER_GOALS]` block, dossier promotion/curation in `close_day`, `read_past_goal`.
6. Tests (unit throughout; e2e at the end) + system-prompt updates (tools, durable-fact discipline, `[OTHER_GOALS]`).
