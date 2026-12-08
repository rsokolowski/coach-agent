# Admin usage panel — design

**Status:** approved (2026-06-22), implementation in progress on branch `worktree-admin-usage-panel`.

## Goal

An author-only admin surface showing **per-user LLM usage with cost breakdowns**, plus broader
(non-LLM) usage context. Users are sorted by last active, up to 50 shown, **no pagination in v0**.
Stats are aggregated with **expand-in-place drilldowns**:

```
user (row)  →  that user's days (expand)  →  that day's per-LLM-activity rows (expand)
```

This **supersedes the planned `/internal/costs` dashboard** (CLAUDE.md / spec §7 lists it as
remaining for v1). Update the roadmap deferral table accordingly when this lands.

## Decisions (locked)

| Question | Decision |
| --- | --- |
| How to attribute an `llm_calls` row to an activity | **Add a `source` column** to `llm_calls`; tag at every `recordLlmCall` site. Historical rows stay `NULL` → shown as "legacy". |
| Drilldown navigation | **Expand-in-place** accordion on a single page (no drill-through routes). |
| Time window for the user-list aggregates | **Rolling 30 days.** |
| Metric scope | **LLM cost/tokens/calls + broader non-LLM usage** (messages, sessions, photos, goals). |
| Last-active definition | `GREATEST(latest chat_messages.created_at, latest llm_calls.ts, latest goals.last_activity_at)`. |
| Non-LLM counts placement | **User-row level only.** Day and activity levels stay LLM-cost-focused (matches "user → daily → per-llm-activity"). |

## 1. Placement & gating

- Route: **`/admin/usage`** (server component `page.tsx`, `export const runtime = 'nodejs'`).
- Add **`src/app/admin/layout.tsx`** that gates the whole `/admin` subtree once
  (`if (!isAdmin(session?.user?.email)) notFound()`) and renders a minimal tab nav
  (Access requests · Usage). Existing per-page `isAdmin` checks remain as harmless
  defense-in-depth (no churn to `access-requests/page.tsx`).
- i18n: Polish strings via a new **`AdminUsage`** next-intl namespace in `messages/pl.json`,
  matching the existing `Admin` namespace convention. No hardcoded Polish in components.

## 2. Schema change — activity attribution

Add a nullable column to `llm_calls`:

```ts
source: text('source'),   // LlmSource union below; NULL = pre-migration legacy row
```

- Migration generated via `pnpm db:generate`; inspect the SQL; applied on app boot / `db:migrate`.
- Extend the table index to support the daily/activity grouping. The existing index is
  `(user_id, ts)`. Add `source` awareness where it helps — at minimum keep `(user_id, ts)`;
  optionally add `(user_id, ts, source)`. Decide during implementation based on the query plan;
  data volume is tiny (n=1 → small group) so a plain `(user_id, ts)` scan is acceptable.

### `LlmSource` union

```
'chat'              // trainer conversational turn (loop.ts, origin = chat)
'close_day'         // close-day background job (loop.ts, origin = close_day)
'photo_describe'    // photo ingest + photo-question (describe.ts)
'exercise_research' // exercise→video research / reconciler (research.ts) — "video fetch"
'web_search'        // web_search tool (web-search.ts)
'web_fetch'         // web_fetch tool (web-fetch.ts)
'research'          // Pro-model research escalation tool (tools/research.ts)
'proactive'         // proactive notification copy (notifications/copy.ts)
```

### Threading

- `recordLlmCall` (`src/server/llm/cost.ts`) gains a **required `source: LlmSource` param**.
  Define `LlmSource` in `cost.ts` and export it.
- **Agent loop** (`src/server/agent/loop.ts:200`): the loop records the trainer turn. It must
  receive an **origin** so it tags `'chat'` vs `'close_day'`. Thread a parameter through the loop
  entry (`runAgent`/equivalent); its two callers — the chat SSE route (`api/chat/route.ts`) and
  the job runner (`src/server/jobs/runner.ts`, close_day path) — pass the literal origin.
- **In-loop tools** that make their own LLM calls record their own source at their own sites,
  independent of the loop's origin: `web-search.ts`, `web-fetch.ts`, `tools/research.ts`. So a
  single chat turn can legitimately produce a `chat` row **plus** a `research` row — each is a real
  separate Gemini call with its own cost; this is not double-counting.
- **Standalone call sites**: `photos/describe.ts` → `photo_describe`, `exercises/research.ts` →
  `exercise_research`, `notifications/copy.ts` → `proactive`.
- After threading, `recordLlmCall` has no default for `source` — every call site is updated, so a
  missing source is a compile error, not a silent `NULL`. (NULL is reserved for pre-migration rows.)

## 3. Data model & queries

A server module **`src/server/admin/usage.ts`** exposes `getAdminUsage()` returning the full tree
in 2–3 grouped queries (small data; **no on-expand fetching** — the whole tree is loaded server-side
and the client renders it). All day bucketing uses **`AT TIME ZONE 'Europe/Warsaw'`** per the
project's time conventions (matches `USER_TZ`).

### Window

`WINDOW_DAYS = 30`. The rolling window is `now − 30d` for all aggregates (user totals, daily rows,
activity rows). Compute the cutoff once in app code and pass it into the queries (do not call
`now()` per-row) so tests can pin it.

### User list

- All users, sorted by `last_active` **DESC NULLS LAST**, `LIMIT 50`. No pagination.
- `last_active = GREATEST(MAX(chat_messages.created_at), MAX(llm_calls.ts), MAX(goals.last_activity_at))`.
- Per user, over the 30-day window:
  - LLM: total `cost_usd`, sum `in_tokens` / `out_tokens` / `cache_read_tokens`, call count.
  - Non-LLM: `#messages` (chat_messages, role='user'), `#sessions` (plan_items with
    `status='done'` & `completed_at` in window, via goals→user), `#photos` (photos `status='sent'`,
    `created_at` in window), `#goals` (total goals for user) + active-goal name (status='active', else "—").
- Footer: when total user count > 50, show "pokazano 50 z N".

### Daily level (per user, last 30 days, only days with LLM activity)

- Bucket: `date_trunc('day', ts AT TIME ZONE 'Europe/Warsaw')::date`.
- Per day: total cost, tokens (in/out/cached), call count.

### Activity level (per day)

- Group by `source` (+ `model`): cost, tokens (in/out/cached), call count.

### Backbone query

One grouped query over `llm_calls` at `(user_id, day, source, model)` granularity for the 30-day
window, restricted to the top-50 user ids. Day-totals and user-LLM-totals are rolled up in app code
from this result. Non-LLM counts and `last_active` come from separate small per-user queries (or
CTEs). `user_id IS NULL` rows (de-identified, deleted users) are excluded from the per-user tree and
surfaced as a single **footer line** ("usunięci użytkownicy") for spend reconciliation.

### Return shape (illustrative)

```ts
type ActivityStat = { source: string | null; model: string; costUsd: number;
                      inTokens: number; outTokens: number; cachedTokens: number; calls: number };
type DayStat = { date: string; costUsd: number; inTokens: number; outTokens: number;
                 cachedTokens: number; calls: number; activities: ActivityStat[] };
type UserUsage = {
  userId: string; email: string; name: string | null; lastActive: Date | null;
  costUsd: number; inTokens: number; outTokens: number; cachedTokens: number; calls: number;
  messages: number; sessions: number; photos: number; goals: number; activeGoalName: string | null;
  days: DayStat[];
};
type AdminUsage = { users: UserUsage[]; totalUsers: number; orphanCostUsd: number };
```

## 4. UI — expand-in-place accordion

- Server `page.tsx` calls `getAdminUsage()` and passes the tree to a client accordion
  **`src/ui/admin/UsageTable.tsx`** (`'use client'`). All disclosure state is client-side; no
  network on expand.
- **Row 1 (user):** email/name · last active · 30d cost (emphasised) · tokens · calls · #messages ·
  #sessions · #photos · #goals · active goal. Click → expand days.
- **Row 2 (day):** date · cost · tokens · calls. Click → expand activities.
- **Row 3 (activity):** Polish source label · cost · tokens (in/out/cached) · calls · model.
- Source labels (pl.json `AdminUsage`): chat→"Czat", close_day→"Zamknięcie dnia",
  photo_describe→"Analiza zdjęć", exercise_research→"Wyszukiwanie wideo",
  web_search→"Wyszukiwanie w sieci", web_fetch→"Pobieranie stron", research→"Pogłębiony research",
  proactive→"Powiadomienia", NULL→"Starsze (bez etykiety)".
- Money: USD, helper `formatUsd` (4 dp — costs are sub-cent). Tokens formatted with thousands
  separators.
- No charts in v0 (tables only; Recharts deferred).
- Follow the Base-UI disclosure/accessibility pattern (`aria-labelledby`, not `<Label htmlFor>`),
  per the project gotcha.

## 5. Testing

Per project rules — mock at module boundaries (`@/server/db/client`, `@/server/llm/*`); no real DB
or LLM:

- Unit: `getAdminUsage()` aggregation + rollup (day/user totals derived from the backbone query;
  30-day cutoff pinned; NULL-source → legacy bucket; orphan cost; sort + LIMIT 50).
- Unit: `recordLlmCall` writes `source`; spot-check a couple of threaded call sites tag the right
  source.
- Component: `UsageTable` expand/collapse across the three levels.
- e2e (optional but recommended): non-admin → 404; admin sees the table. Reuse `devLogin` + set
  `ADMIN_EMAILS` for the admin case.
- Gates before any deploy: `pnpm exec tsc --noEmit`, `pnpm test`, `pnpm test:e2e`.

## 6. Out of scope (YAGNI)

Pagination, charts/graphs, CSV export, date-range picker, real-time refresh, per-user budget editing
from the panel, drill-through routes.
