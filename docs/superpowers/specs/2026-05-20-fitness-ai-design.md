# Fitness AI Coach — v1 Design

Status: design (pre-implementation)
Date: 2026-05-20
Author: project author (with Claude collaboration)

### Design revisions

- **2026-06-16 — close_day sees chat + the existing plan.** The close_day job was run blind: `recentMessages: []` and a titles-only week plan, so its "plan tomorrow" step regenerated the next day from scratch and silently overwrote a plan the chat agent had just authored and shown the user (observed in prod). Now close_day is seeded with the last 10 chat messages (mirroring chat) and an `[UPCOMING_PLAN]` block carrying the next 3 days' full payload, and the close prompt validates-then-adjusts: keep the existing plan if it still makes sense, change it via `add_plan_item` only when the day's session/chat warrants, create it if absent, and mention any change in the proactive message. Full spec: `docs/superpowers/specs/2026-06-16-close-day-context-design.md`.
- **2026-06-15 — one session per day.** Collapsed the plan model to a single `plan_item` per `(goal, planned_date)`, DB-enforced by a unique index; `ordinal_in_day` dropped and `add_plan_item` now upserts on the day (never duplicates). Intra-day variety lives in `planned.blocks[]`. The separate `session_review` job is removed: the single "Zamknij dzień" action is the only finalizer (it reconciles the day's session, plans ahead, and sends the one proactive message). Motivated by two prod bugs — a duplicate trainer message (session_review + close_day both firing) and duplicate plan items (blind `add_plan_item` insert with no unique key); the unused multi-session capability was their structural enabler.

## 1. Overview

A personalized AI-coached fitness web app for a single Polish-speaking user (initially the author), with a path to opening it up to a small group later. The user states a specific goal in free text (e.g. "podciągnięcie na jednej ręce w 9 miesięcy", "szpagat w 6 miesięcy", "10 km poniżej 50 min"); the AI builds and continuously adapts a personalized training plan, presents each day's training as a task list with structured logging, maintains a narrative coaching workbook + a self-managed knowledge base, defines progress charts of its own design, and explains its reasoning.

The thesis being tested: **an LLM coach with persistent memory, free-text goal parsing, and adaptive programming is materially better than canned templates or sport-specific apps for someone with specific multi-domain goals.** Build economics for this category are hostile to a startup; build economics for n=1 are excellent. v1 is a personal tool; productization is a v2+ decision based on lived experience.

## 2. Goals and scope

### In scope (v1)
- Google OAuth (only auth method). Multi-tenant ready from day 1.
- User onboarding via chat → typed user profile.
- Single active goal per user at a time. Other goals can exist as paused/archived/completed.
- Goal onboarding via chat → typed goal profile + AI-generated initial plan.
- Daily training presented as a task list with structured logging (sets/reps/RPE/notes/mood).
- AI-driven plan adaptation: every completed task triggers an async background review that may journal observations, update upcoming plan items, refine the workbook, and define/update charts.
- "Close the day" task at end of every day → AI summarizes day + generates tomorrow.
- Always-available chat panel with full context.
- AI-maintained per-goal narrative workbook (markdown).
- AI-managed per-user knowledge base of markdown notes (file tree, descriptions baked into prompt, content read on demand via tools).
- Web search baked in as an agent tool (provider-native).
- AI-defined charts (typed `ChartSpec` resolved server-side from `plan_items` actuals).
- Polish UI and Polish AI output. English system prompts and tool definitions.

### Deferred to v2+
- Health data ingestion (Health Connect, wearables). v1 is manual logging only.
- Multiple concurrent active goals + cross-goal training-load reconciliation.
- Push notifications / "good morning" cron briefs.
- Form check via video / pose estimation.
- Sharing / social features.
- Background scheduled research jobs (research only happens during user-triggered agent runs).
- Workbook versioning UI.
- Output classifier safety layer.

### Non-goals
- Generic workout templates / canned programs of any kind.
- Food logging or nutrition tracking app features. Diet is context the coach is aware of, not a feature.
- Native mobile apps or hardware.

## 3. Stack

| Layer | Choice | Reason |
|---|---|---|
| Frontend framework | Next.js (App Router) + React + Tailwind + shadcn/ui | Boring, standard, AI-tool-fluent ecosystem, Server Actions clean for the form/mutation flow |
| Backend | Same Next.js process (Route Handlers + Server Actions) | No separate API service; one language; simplest deploy |
| Database | Postgres 16 + Drizzle ORM | Type-safe schema-as-code, thin migration story, no runtime engine |
| Auth | NextAuth.js (Auth.js) with Google provider only | OAuth + session/cookie/CSRF is the one place not to roll your own |
| LLM | **Direct provider SDK** — Anthropic SDK preferred (Claude Sonnet 4.6); Google `@google/generative-ai` swappable | Owns the agent loop; better debuggability/testability than Vercel AI SDK; provider-native features (prompt caching, thinking) day-1 |
| Localization | `next-intl` (single locale `pl`) | Standard pattern for Next.js |
| Deploy | docker-compose on a single VM (app + Postgres). Routing (nginx / Cloudflare Proxy) layered separately. | Personal tool simplicity |

No Vercel AI SDK, no LangChain/LangGraph, no Prisma, no Caddy in the architecture.

## 4. Architecture

### 4.1 Topology

Two docker-compose services on a single VM:
- **app** — Next.js process (UI + API + agent loop + in-process job runner). Bound to `127.0.0.1:3000`; reverse proxy in front (out of scope of this design).
- **db** — Postgres 16, persistent named volume.
- **app volume**: `/data/users/{uid}/kb/**.md` bind-mounted from host.

### 4.2 Component layout

```
src/
├── app/
│   ├── (auth)/login/page.tsx
│   ├── (app)/
│   │   ├── today/page.tsx
│   │   ├── plan/page.tsx
│   │   ├── charts/page.tsx
│   │   ├── workbook/page.tsx
│   │   ├── kb/page.tsx
│   │   ├── chat/page.tsx               # 5th-tab full-screen chat
│   │   └── layout.tsx                  # bottom-nav tabs
│   └── api/
│       ├── auth/[...nextauth]/
│       ├── chat/route.ts               # POST → SSE (sync agent)
│       ├── sessions/route.ts           # POST → finalize session + enqueue close_day
│       ├── day/close/route.ts          # POST → 200 + enqueue close_day + job_id
│       ├── jobs/[id]/stream/route.ts   # GET → SSE tail
│       └── charts/[id]/data/route.ts   # GET → resolved chart data
├── server/
│   ├── agent/
│   │   ├── loop.ts                     # tool-calling loop
│   │   ├── context.ts                  # prompt builder
│   │   ├── tools/                      # one file per tool group
│   │   ├── prompts/
│   │   │   └── system.en.md            # English instructions + Polish examples
│   │   └── safety.ts                   # plan-mutation validators
│   ├── jobs/
│   │   ├── runner.ts                   # in-process poll + dispatch
│   │   └── recover.ts                  # startup sweep
│   ├── db/                             # Drizzle schemas + queries
│   ├── fs/                             # KB file ops
│   ├── llm/                            # provider SDK wrapper
│   └── i18n/                           # Polish strings, helpers
└── ui/
    ├── chat/                           # chat panel + structured form renderer
    ├── plan/
    ├── today/
    ├── charts/
    └── workbook/
```

### 4.3 Two ways the agent runs

**Sync (chat):** `POST /api/chat` opens an SSE response. Server runs the agent loop, streaming `message_delta`, `tool_use`, `tool_result`, `final` events to the client. Final assistant message persisted to `chat_messages`.

**Async (session review, close day, future cron):** request endpoint persists user data, inserts an `agent_jobs` row (`type`, `payload`, `status='pending'`), returns 200 (with `job_id` for close-day). An in-process job runner polls (or wakes on Postgres `LISTEN/NOTIFY`), claims a job with `FOR UPDATE SKIP LOCKED`, runs the same agent loop function, persists every event to `agent_job_events`, marks the job done. `/api/jobs/:id/stream` is an SSE tail of that table; a UI can subscribe to a live job or replay a completed one.

One agent loop function, two callers. Same prompt builder, same tool catalog, same system prompt.

### 4.4 Async job runner

In-process, no Redis, no separate worker container. ~80 lines of TypeScript. Backed by two Postgres tables (`agent_jobs`, `agent_job_events`). On process restart, `recover.ts` resets any `running` jobs older than N minutes to `pending`. Easy to swap for `pg-boss` / BullMQ if needed.

## 5. Memory model

Three layers of agent-visible state:

| Layer | Storage | Auto-loaded each turn | Mutated via |
|---|---|---|---|
| User profile | `user_profile(user_id, data jsonb)` | ✓ | `update_user_profile(patch)` |
| Goal profile | `goal_profile(goal_id, data jsonb)` | ✓ (active goal) | `update_goal_profile(patch)` |
| Plan items (typed) | `plan_items(...)` | ✓ (current week) | `add_plan_item`, `update_plan_item`, `delete_plan_item` |
| Recent sessions | from `plan_items` where `status='done'` | ✓ (last 5) | (user UI logs them; agent reads only) |
| Workbook (markdown) | `goal_workbook(goal_id, markdown)` | ✓ full | `workbook_rewrite`, `workbook_edit` |
| Chart defs | `charts(...)` | ✓ definitions | `chart_define`, `chart_update`, `chart_delete` |
| Chart data | derived from `plan_items.actual` | on demand | `get_chart_data(id)` |
| KB files | `/data/users/{uid}/kb/**.md` | **index only** (~50 words / file) | `kb_write`, `kb_delete` |
| Chat history | `chat_messages(...)` | last ~10 turns | append-only |

### 5.1 Workbook

A single markdown text column per goal. The AI's "what I'm coaching and why" living document. Conventional sections (the system prompt enumerates them): `## Aktualny stan`, `## Kontekst użytkownika`, `## Stosowana metodyka`, `## Lekcje`, `## Otwarte hipotezy`, `## Aktywne wykresy`. Soft cap ~2k tokens; AI is instructed to prune/consolidate.

### 5.2 KB

Per-user file tree of markdown notes at `/data/users/{uid}/kb/**.md`. Each file has YAML frontmatter with a `description` (~50 words). The agent walks the directory each turn and builds an index — `path, description, last_modified` per file — that goes into the prompt. The actual content of each file is read on demand via `kb_read`.

No embeddings, no pgvector. At personal-tool scale (≤ 50 files / year), the AI picks files from natural-language descriptions. If the index ever exceeds ~50k tokens, swap-in is a single tool addition (`kb_search(query)`).

## 6. Data model

NextAuth.js owns its standard tables (`users`, `accounts`, `sessions`, `verification_tokens`). App-specific tables below.

### 6.1 Tables (SQL-ish shorthand)

```sql
user_profile
  user_id     uuid PK FK → users.id
  data        jsonb              -- UserProfile (see 6.2)
  updated_at  timestamptz

goals
  id           uuid PK
  user_id      uuid FK → users.id
  name         text                -- "Podciągnięcie na jednej ręce w 9 miesięcy"
  status       text                -- 'active' | 'paused' | 'archived' | 'completed'
  started_at   timestamptz
  target_date  date NULL
  completed_at timestamptz NULL
  -- partial unique index: at most one row per user_id with status='active'

goal_profile
  goal_id     uuid PK FK → goals.id
  data        jsonb              -- GoalProfile (see 6.2)
  updated_at  timestamptz

goal_workbook
  goal_id     uuid PK FK → goals.id
  markdown    text
  updated_at  timestamptz

plan_items                         -- one item per (goal, planned_date); see Design revision 2026-06-15
  id              uuid PK
  goal_id         uuid FK → goals.id
  planned_date    date
  type            text             -- 'work'|'mobility'|'cardio'|'rest'|'close_day'|'custom'
  status          text             -- 'planned'|'done'|'skipped'
  planned         jsonb            -- PlannedPayload (intra-day variety lives in planned.blocks[])
  actual          jsonb NULL       -- ActualPayload (when status='done')
  user_notes      text NULL
  completed_at    timestamptz NULL
  created_at, updated_at
  -- UNIQUE index: (goal_id, planned_date)   -- DB-enforces one item per day; add_plan_item upserts
  -- index: (goal_id, completed_at desc) WHERE status='done'

charts
  id           uuid PK
  goal_id      uuid FK
  name         text
  spec         jsonb              -- ChartSpec
  created_at, updated_at

chat_messages
  id           uuid PK
  user_id      uuid FK
  goal_id      uuid FK NULL
  role         text              -- 'user' | 'assistant'
  source       text              -- 'chat' | 'proactive'
  content      text
  metadata     jsonb NULL        -- structured form, tool-use trace summary, etc.
  created_at   timestamptz
  -- index: (user_id, goal_id, created_at desc)

agent_jobs
  id           uuid PK
  user_id      uuid FK
  goal_id      uuid FK NULL
  type         text              -- 'close_day'|'exercise_research'|'manual'
  payload      jsonb
  status       text              -- 'pending'|'running'|'done'|'failed'
  created_at, started_at NULL, completed_at NULL
  error        text NULL
  -- index: (status, created_at)

agent_job_events
  id           bigserial PK
  job_id       uuid FK → agent_jobs.id
  ts           timestamptz
  type         text              -- 'tool_use'|'tool_result'|'message_delta'|'final'|'error'
  payload      jsonb
  -- index: (job_id, id)

agent_audit
  id           bigserial PK
  user_id      uuid FK
  goal_id      uuid FK NULL
  ts           timestamptz
  tool         text
  input        jsonb
  result       jsonb

llm_calls
  id                       bigserial PK
  user_id                  uuid FK NULL
  ts                       timestamptz
  model                    text
  in_tokens                int
  out_tokens               int
  cache_read_tokens        int
  cache_creation_tokens    int
  cost_usd                 numeric(10,4)
```

KB files live on disk; no DB row per file.

### 6.2 Key jsonb shapes (TypeScript)

```typescript
type UserProfile = {
  basics: {
    age?: number;
    sex?: 'male' | 'female';
    weight_kg?: number;
    height_cm?: number;
  };
  notes: string;       // markdown, AI-organized
                        // Conventional sections (Polish):
                        //   ## Kontekst treningowy
                        //   ## Sprzęt
                        //   ## Dieta
                        //   ## Ograniczenia i historia
                        //   ## Inne
};

type GoalProfile = {
  statement: string;
  target?: {
    metric: string;       // 'one_arm_pullup_reps', 'split_angle_deg_left', '10k_time_sec'
    value: number | string;
    deadline?: string;    // ISO date
  };
};

type PlannedPayload = {
  title: string;          // "Heavy Pull" (PL)
  type_detail?: string;
  blocks: Array<{
    name: string;         // "Główna praca", "Akcesoria"
    exercises: Array<{
      exercise_name: string;          // Polish, e.g. "podciąganie z obciążeniem"
      exercise_tag?: string;          // "pulling", "core", "mobility"
      target: {                       // soft schema; agent may add fields when needed
        sets?: number;
        reps?: number | { min: number; max: number };
        weight_kg?: number | 'BW' | { min: number; max: number };
        rpe?: number | { min: number; max: number };
        duration_sec?: number;
        distance_m?: number;
        pace_sec_per_km?: number;
        rest_sec?: number;
        notes?: string;
      };
    }>;
  }>;
  estimated_duration_min: number;
  coach_notes?: string;              // shown to user: why this session
};

type ActualPayload = {
  blocks: Array<{
    name: string;
    exercises: Array<{
      exercise_name: string;
      sets: Array<{
        reps?: number;
        weight_kg?: number;
        rpe?: number;
        duration_sec?: number;
        distance_m?: number;
        pace_sec_per_km?: number;
        notes?: string;
      }>;
      skipped?: boolean;
    }>;
  }>;
  felt?: 'great' | 'good' | 'meh' | 'bad';
  duration_min?: number;
  user_notes?: string;
};

type ChartSpec = {
  type: 'line' | 'bar' | 'scatter';
  title: string;                       // Polish
  x_axis_label?: string;
  y_axis_label?: string;
  source: {
    from: 'plan_items_done';           // v1 only source
    filter?: {
      exercise_name?: string;
      exercise_tag?: string;
      date_from?: string;
      date_to?: string;
    };
    metric:
      | 'max_weight' | 'total_volume' | 'top_set_weight' | 'reps_at_top_set'
      | 'max_duration_sec' | 'total_distance_m' | 'avg_pace_sec_per_km'
      | 'avg_rpe' | 'session_count'
      | { custom_jsonpath: string; agg: 'max'|'min'|'avg'|'sum'|'last' };
    bucket: 'session' | 'day' | 'week' | 'month';
    smoothing?: 'none' | 'ema7' | 'ema14';
  };
};

type StructuredForm = {
  prompt?: string;
  questions: Question[];
};

type Question =
  | { type: 'single_select'; key: string; question: string;
      options: { value: string; label: string; description?: string }[]; note?: string }
  | { type: 'multi_select'; key: string; question: string;
      options: { value: string; label: string }[]; min?: number; max?: number; note?: string }
  | { type: 'number'; key: string; question: string;
      unit?: string; min?: number; max?: number; step?: number; default?: number; note?: string }
  | { type: 'text'; key: string; question: string;
      placeholder?: string; multiline?: boolean }
  | { type: 'date'; key: string; question: string; note?: string }
  | { type: 'boolean'; key: string; question: string; note?: string };
```

Every selection-style question allows an optional free-text note alongside (UI: a "+ dodaj notatkę" collapsed expander). Notes are first-class signal — the agent is instructed to prioritize them.

### 6.3 Chart data resolution

There is no chart data table. When a chart is rendered, server reads the `ChartSpec` and translates `source` into a parameterized SQL query against `plan_items` where `status='done'`, unnesting the `actual` jsonb. Returns `[{ t, val }]` time series. One resolver function (~150 lines) covers all metric values + the `custom_jsonpath` fallback.

If we later need to chart things that aren't part of training sessions (bodyweight, mood, sleep), we add a small `ai_metrics(goal_id, kind, ts, value, notes)` table + a second `source: 'ai_metrics'` branch in the resolver. Out for v1.

## 7. Agent

### 7.1 Loop

A single async generator function in `server/agent/loop.ts`. Two callers: the chat SSE route (pipes events to HTTP) and the job runner (persists events to `agent_job_events`).

```typescript
async function* runAgent(input: AgentInput): AsyncIterable<AgentEvent> {
  const messages = await buildInitialMessages(input);
  let iter = 0;

  while (iter++ < MAX_ITERATIONS /* 25 */) {
    const stream = llm.messages.stream({
      model: MODEL_ID,
      system: SYSTEM_PROMPT,           // marked cache_control: ephemeral
      messages,
      tools: TOOL_CATALOG,
    });

    // collect text + tool_uses while yielding deltas
    // ... (full code in implementation)

    if (collected.toolUses.length === 0) {
      const form = extractStructuredForm(collected.text);
      yield { type: 'final', text: collected.text, form };
      return;
    }

    // execute each tool, append tool_results to messages
    // ... yield tool_use / tool_result events
  }
  yield { type: 'error', error: 'max iterations reached' };
}
```

Max 25 iterations per agent run. Tool execution errors are returned to the model as `tool_result` content (`{ error: '...' }`) so the model can recover.

### 7.2 Context building

System prompt is static across all users and turns; marked with `cache_control: { type: 'ephemeral' }` so Anthropic caches it.

**Time-awareness convention.** Frontier LLMs are unreliable about "now" without explicit help. The context builder injects time metadata as bracketed prefixes the system prompt teaches the model to treat as metadata, not user-typed content:

- Each historical message text is prefixed with `[YYYY-MM-DD HH:MM Wd]\n` — when it was sent in the user's local timezone, with Polish short weekday (`Pon`/`Wt`/`Śr`/`Czw`/`Pt`/`Sob`/`Nd`).
- The current user message gets a `[Teraz: YYYY-MM-DD HH:MM Wd Europe/Warsaw]\n\n` preamble — "now" in the user's local time.
- The user's timezone is `Europe/Warsaw` (hardcoded for v1 — single-locale Polish app; sourced from `user_profile.timezone` in P2+ if multi-region support is ever needed).
- All workbook entries, KB notes, and agent journal lines the LLM authors must be date-prefixed (e.g. `## 2026-05-21 (Wt)`) so chronology survives without separate metadata.

Per-turn user-side context (rebuilt each call) is one `user`-role message at the top of `messages`:

```
[USER_PROFILE]
basics: { age: 32, sex: male, weight_kg: 75, height_cm: 178 }
notes: <markdown>

[ACTIVE_GOAL_PROFILE]
statement: "..."
target: { metric: ..., value: ..., deadline: ... }

[GOAL_WORKBOOK]
<full markdown>

[CURRENT_WEEK_PLAN]
- Mon 2026-05-19 #0 work "Heavy pull" planned/done
- ...

[RECENT_SESSIONS]
- 2026-05-17 ...

[CHART_DEFINITIONS]
- ...

[KB_INDEX]
- calisthenics/one-arm-pullup-progressions.md — <description>. Last updated 2026-05-19.
- ...

[RECENT_CHAT]
user: ...
assistant: ...
user: <current message>
```

Typical sizes: ~5–12k user-side tokens + ~3–5k system (cached). Per-turn fresh cost ~$0.03–0.08 with Claude Sonnet 4.6.

### 7.3 Tool catalog

```
# Reads (auto-loaded data is in context; these are for deeper / fresher fetches)
get_plan_item(id)
list_plan_items(date_from, date_to)
get_chart_data(chart_id)
get_recent_sessions(limit, exercise_name?)

# Profile / Goal writes
update_user_profile(patch)              # merge-patch jsonb
update_goal_profile(patch)
workbook_rewrite(content)
workbook_edit(find, replace)

# Plan
add_plan_item(date, type, planned, coach_notes?)   # one item/day; upserts on (goal, date), never duplicates
update_plan_item(id, planned?, coach_notes?)   # cannot touch .actual
delete_plan_item(id)

# Charts
chart_define(name, spec)
chart_update(id, name?, spec?)
chart_delete(id)

# KB
kb_read(path)
kb_write(path, description, content)
kb_delete(path)

# Research
web_search(query, max_results?)
web_fetch(url)
```

Notable absences:
- No `log_session`. Sessions are logged exclusively by users via the UI → server writes `plan_items.actual`. The agent never fabricates user data.
- No `delete_chat_message`, no `delete_user`. Destructive actions on history are out of band.

Every mutation tool is wrapped server-side in an `agent_audit` insert.

### 7.4 System prompt structure

English instructions + Polish output examples. Skeleton in `src/server/agent/prompts/system.en.md`:

```
You are a personalized fitness coach for one Polish-speaking user. ...

# CRITICAL: Output language
Always write to the user in Polish. ...

# Output style examples (Polish)
...

# How you remember things
...

# Operating principles
1. Bias to intelligence over speed.
2. Search your KB first; web_search only when KB lacks what you need; persist what you learn.
3. Safety: never prescribe progressions > ~10-15%/week on novel movements; honor declared injuries strictly.
4. Update the workbook proactively.
5. Use structured forms (embed ```form ... ```) when asking a typed question.
6. When changing the plan, briefly tell the user what you changed and why.

# Invocation contexts
- chat: a user is waiting. Be concise. Use forms.
- close_day: the only background context, and the only time you speak unprompted. It is seeded with recent chat context (the last 10 messages, mirroring chat) and an `[UPCOMING_PLAN]` block (the next 3 days' full plan). Reconcile the day's single session, summarize the day, **validate the already-scheduled upcoming plan against the day's session and chat — adjust only if warranted, leave it otherwise, and signal any change in the proactive message**, update workbook & charts, then send one proactive chat message. (Per Design revision 2026-06-15 there is no separate session_review job — closing the day is the single finalizer. Per Design revision 2026-06-16 close_day is no longer blind — it sees chat + the existing plan and validates rather than regenerates.)

# Forms — embedding structured questions
At the end of your final message, you may include a fenced block:
  ```form
  { "questions": [...] }
  ```
```

### 7.5 Structured form embedding

The agent emits a fenced ```` ```form ... ``` ```` block in its final message. The loop parses it; on success, strips the block from the visible text and yields it as part of the `final` event. On parse failure, log + render the raw block.

Form submission becomes a normal user message with a serialized body:

```
Form answers:
- max_pullups: 12
- last_set_rpe: rpe_8   (note: "ale ostatni rep wyciskany z machaniem")
```

No special "form result" message type.

### 7.6 Safety (light, v1)

**Plan-mutation validators** — deterministic, run server-side after every `add_plan_item` / `update_plan_item`. v1 scope:
- Volume jump per exercise vs last 2 weeks < 25%
- Weight progression per exercise per week < 15%
- Sessions per week ≤ stated availability + 1

On validator failure, the mutation is rejected and the agent receives a `tool_result` error explaining why, prompting it to revise.

**Injury / constraint enforcement** is NOT in the deterministic validator for v1, because constraints live in free-form `user_profile.notes` markdown rather than a typed list — there's nothing reliable to match against. Enforcement relies on the system prompt: "Honor declared injuries strictly. Cross-check `user_profile.notes` constraints section before prescribing any movement." Productization path: either (a) introduce a typed `constraints: string[]` field, or (b) gate plan mutations on a Haiku-class LLM check against the notes. Both are out of v1.

**Input filter** (Haiku-class classifier for red-flag user messages): scaffolded but off by default in v1. Turn on for productization.

**Output classifier**: not in v1.

## 8. UX

### 8.1 Navigation

Five-tab bottom nav (mobile-first PWA), `pl` labels:

`Dziś` · `Plan` · `Wykresy` · `Notatnik` · `Czat`

### 8.2 Onboarding flow

First login: server-side check — if `user_profile.data IS NULL` or there is no goal with `status='active'`, redirect to `/chat`. The AI introduces itself, captures basics and notes via mixed free-text + structured forms, asks for the user's first goal, probes goal-specifics, generates the initial plan, and then redirects to `/today` once `user_profile.data` is set and an active goal exists.

Onboarding is just a chat conversation in the same chat view — not a separate wizard. The same loop, same tools. The system prompt's "invocation context" section includes onboarding guidance. Multi-turn; resumable across sessions (user can close the browser and come back; `/chat` reconstructs from `chat_messages`).

### 8.3 Today view (`/today`)

Today's single `plan_item` (one per day). Collapsed by default (title + status + meta). Tap to expand:

- Blocks rendered as sections (`## Główna praca`, `## Akcesoria`).
- Each exercise: name, planned target, prefilled set inputs (start from `target` values), "+ dodaj set" link, optional comment per exercise.
- "Notatka coacha" callout shows `planned.coach_notes`.
- Per-task quick mood selector (🙂 ok / 😀 super / 😕 słabo) → `actual.felt`.
- Logging the session is the close: the sticky "★ Zamknij dzień" CTA inside the logger finalizes the `actual` (`POST /api/sessions` → status `done`) AND enqueues `close_day`, then opens a live SSE view of the run. There is no "save without closing" — finalizing the day's one session is closing the day. (A standalone "★ Zamknij dzień" card appears only when there's no still-planned item to log — e.g. the day's session is already logged, or nothing was scheduled.)

### 8.4 Plan view (`/plan`)

Week-grid: rows = weeks, columns = days. Cells show plan items collapsed with type icons. Tap day → expanded view (same component as Today). Default scroll position: current week.

### 8.5 Workbook view (`/workbook`)

Read-only markdown render of the active goal's workbook with "aktualizowano <ts>" header. No edit affordance; user influences via chat.

### 8.6 Charts view (`/charts`)

Vertical stack of charts. Each header has a chevron menu → "Zapytaj AI o ten wykres" → opens chat with prefilled prompt. Empty state when no charts defined yet.

### 8.7 KB view (`/kb`)

File-tree of `/data/users/{uid}/kb/`. First-level folders shown as sections (when present); flat-at-root is also fine. Each file row shows filename + description + last-modified. Tap → full markdown render with breadcrumbs. Top-of-page substring search over filename + description.

### 8.8 Chat view (`/chat`)

Full-screen chat conversation with the agent. Scroll-back to history (paginated from `chat_messages`). Live text input at the bottom. The agent's messages can include structured form cards (see 8.9) and tool-use chips. SSE-driven streaming during sync agent runs.

When `/chat` is opened from a context (e.g., the "Zapytaj AI o ten wykres" menu in Charts), the URL carries a prefilled prompt as a query string; the client posts it immediately as the user's first message.

### 8.9 Structured form rendering

In the chat panel, the agent's final message can include one or more form cards below its text. Each card renders:
- Small uppercase label (`q-label`)
- Bold question text
- Appropriate control (radio / checkboxes / number input / text / date / boolean toggle)
- Optional "+ dodaj notatkę" expander → text input
- Submit button on the last card (or per-card if AI wants stage-by-stage answers)

A live text input is always present at the bottom of the chat panel — the user is never forced into a form.

Tool-use during agent thinking renders as compact chips ("🔍 web_search …", "✏️ kb_write calisthenics/…") under the streaming text.

## 9. Localization

Single locale `pl`. `next-intl` for UI strings. URLs not prefixed.

| Layer | Language |
|---|---|
| UI strings, buttons, errors | Polish |
| DB enum values, code identifiers | English |
| **System prompt instructions** | **English** |
| **System prompt examples + tone guide** | **Polish** |
| Tool names + parameter descriptions | English |
| Workbook content (AI-authored) | Polish |
| KB content (AI-authored, summarizing sources of any language) | Polish |
| Chat content | Polish |
| Plan item titles / coach notes / exercise names | Polish |
| Structured form `question` and option `label` | Polish |
| Structured form `key` and option `value` | English |

The system prompt explicitly instructs the model: respond in Polish, keep English technical terms (RPE, 1RM, GTG, EMOM) untranslated and explain briefly on first use, when summarizing English sources to KB translate but keep citations + author names original.

Pre-launch check: grep server-rendered HTML for stray English from defaults (Next.js error pages, react-hook-form messages, date pickers).

## 10. Deployment and dev

### 10.1 docker-compose

```yaml
services:
  app:
    image: fitness-ai:${VERSION:-latest}
    restart: unless-stopped
    environment:
      DATABASE_URL: postgres://app:${PG_PASSWORD}@db:5432/fitness
      AUTH_SECRET: ${AUTH_SECRET}
      AUTH_GOOGLE_ID: ${AUTH_GOOGLE_ID}
      AUTH_GOOGLE_SECRET: ${AUTH_GOOGLE_SECRET}
      LLM_PROVIDER: ${LLM_PROVIDER:-anthropic}
      ANTHROPIC_API_KEY: ${ANTHROPIC_API_KEY:-}
      GOOGLE_API_KEY: ${GOOGLE_API_KEY:-}
      DATA_ROOT: /data
    volumes:
      - app-data:/data
    depends_on:
      db: { condition: service_healthy }
    ports:
      - "127.0.0.1:3000:3000"
  db:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: app
      POSTGRES_PASSWORD: ${PG_PASSWORD}
      POSTGRES_DB: fitness
    volumes:
      - pg-data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U app -d fitness"]
      interval: 5s
      timeout: 3s
      retries: 5
volumes:
  app-data:
  pg-data:
```

### 10.2 Image build

Multi-stage Dockerfile: `node:22-alpine` deps + `next build` + `drizzle-kit generate` → runtime image with `.next/standalone` + migrations + minimal node modules. Single `CMD ["node", ".next/standalone/server.js"]`.

### 10.3 Migrations

`drizzle-kit generate` produces numbered SQL files in `drizzle/`, committed to git. On app startup, `node ./scripts/migrate.js` runs pending migrations against `$DATABASE_URL` before the HTTP server binds. Records applied migrations in `_drizzle_migrations`.

### 10.4 Local dev

```
pnpm install
docker compose -f compose.dev.yml up -d db
cp .env.example .env.local
pnpm db:migrate
pnpm dev
```

`compose.dev.yml` runs only Postgres; app is native `next dev` with HMR. KB writes to `./local-data/`. `pnpm db:seed` creates a test user + sample plan/sessions.

### 10.5 Secrets

`.env` files locally (gitignored). On the VM: single `.env` mode 0600, sourced by docker-compose. Vault/Doppler deferred.

### 10.6 Observability

- `pino` structured JSON logs to stdout; captured by docker / journald.
- `agent_audit` table for every mutation (browseable via psql).
- One synthetic check daily: hits `/api/health` + chat endpoint with a canary user; alerts via Discord/Telegram webhook on failure.
- No Prometheus/Grafana in v1.

### 10.7 Cost monitoring

Every LLM call logs to `llm_calls(uid, ts, model, in_tokens, out_tokens, cache_read_tokens, cache_creation_tokens, cost_usd)`. Internal `/internal/costs` page (auth-gated) shows daily/weekly/monthly + per-user. Catches runaway agent loops early.

### 10.8 Deploy flow

```
ssh <prod-host>
cd <deploy-dir>
git pull
docker compose pull || docker compose build
docker compose up -d
```

No CI/CD in v1. Brief downtime acceptable.

### 10.9 First-run bootstrap

App starts → migrations apply → no users → first Google login creates user row → onboarding chat detects `user_profile.data IS NULL` → conversation kicks off → eventually first goal + plan generated → land on `/today`. No admin UI, no seed-yourself ritual.

## 11. Open questions / future considerations

- **LLM provider final decision.** Spec assumes Claude Sonnet 4.6 (preferred). Gemini 2.5 Pro is a viable swap; the abstraction in `server/llm/` should make the switch trivial. Decision can be deferred to first implementation week.
- **Charts library.** Recharts vs Visx vs ECharts. Decision deferred to implementation; default to Recharts (most-paved-path with React + shadcn).
- **Concurrency model for agent jobs.** Single concurrent job per user vs unbounded? Default: 1 concurrent run per user (advisory lock keyed on user_id during job pickup), to avoid two parallel agent runs writing inconsistent state.
- **KB file path conventions.** AI decides organically. System prompt should suggest top-level folders by domain (`calisthenics/`, `mobility/`, `running/`, `methodology/`, `personal/`) but not enforce.
- **Pagination/limits in auto-loaded context.** Hard-cap recent sessions auto-load at 5 and recent chat at 10; provide tools (`get_recent_sessions`, `list_plan_items`) for the agent to ask for more.
- **Workbook overflow.** Soft cap ~2k tokens; if exceeded, prompt the agent to consolidate. Hard cap to be determined empirically — likely 4k tokens before forced summarization.
- **Productization gates.** Before opening to >5 users, add: rate limiting, monthly cost cap per user, output safety classifier, ToS, account deletion, GDPR export.

## 12. Spec review checklist

- [x] Scope is bounded; deferred items explicitly listed.
- [x] Architecture is single-VM, single-language, no external services beyond LLM/web-search APIs.
- [x] Data model is concrete enough to start writing Drizzle schemas.
- [x] Agent loop is concrete enough to write in ~200 lines.
- [x] All decisions reached during brainstorming are pinned.
- [x] Localization rules explicit.
- [x] No "TBD" or placeholder fields remain.
