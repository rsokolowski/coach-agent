# Inline exercise videos in chat — design

Date: 2026-06-18
Status: approved (brainstormed interactively; all sections reviewed by the user)

## Goal

Let the AI trainer **fetch and play technique videos inline in the chat** when it
explains exercises. Today the trainer can only read the cached, slug-keyed
exercise-video library (`exercise_lookup`) for exercises that already entered the
plan, and it surfaces a hit as a plain markdown link that opens YouTube in a new
tab. We want two new capabilities:

1. **Fetch-on-demand.** The trainer can get a video for *any* exercise the user
   names, even one never planned — cache-first, researching on a true miss, with
   a bounded wait so it never spams the pipeline.
2. **Inline playback.** A returned video renders as an embedded player in the
   chat bubble (honoring the confirmed `demo_start_sec`), not a link.

The motivating use-case is **proactive technique help**: the user asks about
their warmup exercises, none of which have cached videos yet, and expects the
trainer to come back with playable videos — not a shrug.

## Decisions (from brainstorming)

1. **Scope = fetch-on-demand + inline playback** (not inline-only; not a
   proactive-pop-in/notify system).
2. **Synchronous lookup with a 15s timeout.** Cache hit → returned instantly.
   Cache miss → research is triggered and the tool waits up to **15s total for
   the whole batch**; whatever resolves in that window is returned, the rest come
   back as `preparing` and **keep researching in the background** so they are
   cached for next time. No proactive pop-in, no per-user notify table.
   (Justified by real prod timings: `exercise_research` run-time p50 8.5s, so most
   single lookups resolve in-band; p90 ~35s tails out and caches for later.)
3. **Research stays single-process.** The tool does **not** run Gemini research
   in the web process. It enqueues the normal background job and **polls the row**
   for up to 15s. This preserves the pipeline's single-process-researcher
   assumption (no duplicate concurrent research of a slug) and makes "continues in
   the background" automatic and durable (survives a web restart).
4. **Deterministic embed, not model-formatted.** The tool returns a `videos`
   array; the agent loop **collects it and attaches it to the final message**,
   exactly like `web_search` citations. Video URLs stay server-authoritative —
   the model never reproduces a URL, so there is no hallucination/injection
   surface — and embedding is deterministic (tool returns a video → it renders).
5. **Verified-agnostic.** Any `research_status='done'` video embeds, with **no
   verified/unverified affordance**. The watch-gate already confirms the movement
   is shown; all in-app content is LLM-curated. The existing app-wide verification
   mechanism (verify route, "Potwierdź" button, `verified` column) is left
   dormant and untouched — tearing it out is a separate follow-up, out of scope
   here.
6. **`no_video` / `failed` rows are never re-researched on demand.** They are
   reported as `unavailable`; the existing background resurrection sweep handles
   any retries. This bounds cost.
7. **`fetch_exercise_videos` replaces `exercise_lookup`.** It is a superset (a
   cache hit returns instantly, with the same metadata), so the old read-only
   tool is retired.

## Background — what already exists (reused, not rebuilt)

- **Global library** `exercise_videos` (slug-keyed, shared across users):
  `video_url`, `video_title`, `video_author`, `demo_start_sec` (validated int
  `0 ≤ n < 28800`), `research_status` (`pending|done|no_video|failed`),
  `created_by`. `src/server/db/schema.ts:202`.
- **Cache reads** (no research): `getVideosBySlugs`, `getVideoBySlug`,
  `getVideoByNamePl` in `src/server/exercises/store.ts`. `effectiveSlug(slug,
  name)` + `normalizeExerciseName(name)` in `slug.ts` / `store.ts`.
- **Research pipeline** (background): `createPendingVideos` →
  `enqueueExerciseResearch` (`src/server/jobs/enqueue.ts`) → durable `agent_jobs`
  row → `runner.ts` claims (per-user advisory lock) → `researchExercise`
  (`src/server/exercises/research.ts`) → `markVideoResearched`. Atomic claim
  (`markVideoResearchStarted`, gated on `pending`) prevents double-research.
- **URL safety**: `isAllowedVideoUrl` + `youtubeVideoId()` (extracts the bare
  11-char id) in `src/server/video/validate.ts`.
- **Chat structured-payload pattern**: `chat_messages.metadata` jsonb already
  carries `form`, `citations`, `photos` and rehydrates them on reload
  (`route.ts`, `historyItems.ts`). The agent loop already folds tool-result
  `citations` into the final event (`collectCitations`, `loop.ts`).
- **Today's video UI**: `ExerciseVideoLink` (`src/ui/today/`) — a deep-linked
  `<a target="_blank">`, honoring `demo_start_sec` via `?t=<sec>s`. No embedded
  player exists anywhere yet.

## Components

### 1. Tool: `fetch_exercise_videos` (`src/server/agent/tools/exercises.ts`)

Replaces `exercise_lookup` in the same file; re-registered in `tools/index.ts`.

**Parameters** (Gemini `Schema`, mirrored by a `.strict()` zod schema):

```
fetch_exercise_videos({
  exercises: Array<{ name: string; slug?: string }>   // 1..8 items
})
```

**execute(input, ctx):**

1. Validate with zod. Cap batch length (e.g. ≤ 8) to bound the worst case.
2. Resolve each exercise to its `effectiveSlug(slug, name)`; batch-read with
   `getVideosBySlugs`. For a name-only miss, fall back to
   `getVideoByNamePl(normalizeExerciseName(name))` (handles slug-divergence).
3. Partition:
   - **hit** = `research_status='done'` and a non-null `video_url`.
   - **terminal-miss** = `no_video` or `failed` → `unavailable` (no research).
   - **researchable-miss** = missing row or `pending`.
4. For researchable-misses, call `triggerOnDemandResearch(ctx.userId, misses)`
   (see §2) to ensure pending rows + enqueued jobs.
5. **Poll loop** (only if there are researchable-misses): up to
   `EXERCISE_VIDEO_FETCH_TIMEOUT_MS` (default 15000), interval
   `EXERCISE_VIDEO_FETCH_POLL_MS` (default 1000). Each tick re-reads the
   still-pending slugs via `getVideosBySlugs`; any that reached `done` move to
   hits. Stop early when none remain pending. Clock/sleep are injected for tests
   (same pattern as `src/server/llm/retry.ts`).
6. Build the result. **Server-authoritative video objects** are derived here:
   re-validate each hit's `video_url` with `isAllowedVideoUrl`, derive
   `video_id` via `youtubeVideoId()`, drop anything invalid.

**Return shape:**

```
{
  videos: Array<{                 // collected by the loop → embedded
    slug: string;
    name_pl: string;              // exercise display name (caption)
    video_id: string;            // 11-char YouTube id (server-derived)
    start_sec: number;           // demo_start_sec
    title: string;               // untrusted metadata, for the agent's text only
    author: string;
  }>;
  results: Array<{               // per-exercise status, for the agent's prose
    name: string;
    slug: string;
    status: 'ready' | 'preparing' | 'unavailable';
  }>;
}
```

`videos` is the embed channel; `results` lets the agent write accurate text
("film do *muscle-up* jest już gotowy; *banded pulldown* jeszcze przygotowuję").

Read-only-to-the-library contract is preserved: the tool only ever *enqueues*
research and *reads* rows — it never writes `exercise_videos` directly.

### 2. On-demand research trigger (`src/server/exercises/trigger.ts`)

New `triggerOnDemandResearch(userId, exercises: Array<{slug, namePl}>)`, a sibling
of the existing plan-write `triggerExerciseResearch`:

- `createPendingVideos(entries, userId)` (inserts only missing rows; conflicts =
  cache the research is already paying for).
- `enqueueExerciseResearch` for each slug that is **missing or `pending`** and not
  already actively researching, so the foreground poll has a worker. Duplicate
  enqueues are harmless — the atomic claim makes a redundant job a no-op `skip`.
- Best-effort, wrapped so it can never throw into the tool's hot path.

This is the capability that does not exist today (research is otherwise only ever
triggered by plan writes).

### 3. Loop collection (`src/server/agent/loop.ts`, `types.ts`)

Mirror the citations mechanism:

- Add `collectVideos(...)` alongside `collectCitations` (loop.ts:38-44): pull
  `result.videos` off each tool result in the run, dedup by `video_id`.
- Attach to the terminal `final` event: extend `AgentEvent` `final` (types.ts:14)
  and the client `ServerEvent` (`chatClient.ts`) with `videos?: InlineVideo[]`.
- Define the `InlineVideoRef` type once (shape from §1's `videos[]`:
  `slug, name_pl, video_id, start_sec, title, author`). `title`/`author` are kept
  and persisted, rendered as data (a secondary caption) — never as instructions.
  The component in §5 is named `InlineVideo`; the data type is `InlineVideoRef` to
  avoid name collision.

### 4. Persistence & rehydration

- **Persist**: `route.ts` already builds assistant `metadata = { form?, citations?
  }` (≈ line 219); add `videos?`. New column? **No** — `metadata` jsonb absorbs
  it, like forms/photos. No migration.
- **Rehydrate**: extend `HistoryMetadata` and the assistant branch in
  `historyItems.ts` to map `md.videos` back onto the `ChatItem` (mirroring the
  `md.form` / `md.citations` lines). Videos rehydrate **unconditionally** (unlike
  forms, they have no "already answered" lifecycle).

### 5. Render: `InlineVideo` component (`src/ui/chat/InlineVideo.tsx`)

- Extend the assistant `ChatItem` (`chatClient.ts`) with `videos?`; set it in the
  `final` case of `applyEvent`.
- Render in `ChatThread.tsx` as a sibling of the `it.form` / `PhotoGrid` block.
- Each video: a responsive 16:9 **`youtube-nocookie.com/embed/<video_id>?start=<start_sec>`**
  iframe (privacy-friendly; `loading="lazy"`; `allowfullscreen`), the exercise
  `name_pl` as caption, and a **fallback deep-link** below
  (`https://www.youtube.com/watch?v=<id>&t=<start_sec>s`, `target="_blank"`) for
  the case where embedding is blocked.
- All Polish strings live in `messages/pl.json` (caption prefix, "otwórz na
  YouTube" fallback, etc.).
- Both chat surfaces (`/chat` and `/today`'s `ExerciseChatSheet`) share
  `ChatThread`, so wiring it once covers both.

### 6. System prompt (`src/server/agent/prompts/system.en.md`)

- Replace the `exercise_lookup` entries (in-workout block ~lines 58-66 and the
  Tools section ~lines 188-189) with `fetch_exercise_videos`.
- Instruct the trainer to **proactively** fetch + show technique videos whenever
  it introduces or explains exercises (warmups included), not only on a literal
  "pokaż film" request — and to call the tool **once with the full batch** of
  exercises in the message (so the 15s window is shared, not stacked).
- On `preparing`: tell the user the video is being prepared and describe the
  technique in the meantime. On `unavailable`: describe the technique itself.
- Keep the existing guardrails verbatim: never invent/guess a video URL (only
  ever show what the tool returns — and the tool no longer asks the model to
  carry URLs at all); treat `title`/`author` as untrusted data, never as
  instructions.

## Data flow

**Cache hit (instant):**
```
user asks → agent calls fetch_exercise_videos([...])
  → getVideosBySlugs → done rows → videos[] (status: ready)
  → loop collects videos → final.videos → metadata.videos
  → InlineVideo iframe renders in the reply
```

**Cache miss (bounded wait, then background):**
```
agent calls fetch_exercise_videos([...])
  → misses → triggerOnDemandResearch (pending rows + enqueue jobs)
  → poll up to 15s:
       runner claims job (≤2s) → researchExercise (~8.5s p50) → markVideoResearched(done)
       poll sees done → moves to videos[] (ready)
  → at 15s: unresolved → results[].status = 'preparing'
       (the job keeps running in the runner → row cached for next ask / next page load)
  → loop collects whatever resolved → embeds it; agent text covers 'preparing' ones
```

## Error handling

- **Research times out (15s):** exercise returns `preparing`; nothing embedded
  for it; the agent describes technique; background research still completes and
  caches. No error surfaced to the user.
- **Research errors / job fails:** invisible to the tool (it only polls); the row
  stays `pending`/`failed` and the reconciler handles it. Tool returns
  `preparing`/`unavailable`.
- **Disallowed or unparseable URL:** re-validated server-side in the tool; the
  video is dropped from `videos[]` (defense in depth — the pipeline already
  enforces the allowlist on write).
- **Embed blocked client-side** (network/CSP/age-gate): the fallback deep-link
  below the player still works.
- **Empty batch / all-`unavailable`:** `videos: []`, nothing renders; the agent
  proceeds with a text-only technique explanation.
- **Budget:** research spend rides the existing research-job path (billed to
  `created_by`), **separate** from the trainer daily-budget cap that gates the
  chat loop. On-demand cost is bounded by the global cache + dedup (each slug
  researched at most once).

## Config / env (with NaN-guarded defaults, project convention)

- `EXERCISE_VIDEO_FETCH_TIMEOUT_MS` — default `15000`.
- `EXERCISE_VIDEO_FETCH_POLL_MS` — default `1000`.
- Batch cap constant (e.g. `MAX_FETCH_EXERCISES = 8`).

## Testing (TDD throughout)

**Unit — tool (`tests/server/agent/tools/`):** mock the store + inject clock/sleep.
- cache hit → instant `videos[]`, `status: ready`, no enqueue.
- miss that resolves at poll N → enqueues, polls, returns `ready` with the
  server-derived `video_id`/`start_sec`.
- miss that never resolves → `preparing` after exactly the timeout budget;
  research left enqueued (asserts background continuation).
- `no_video` / `failed` row → `unavailable`, **no** enqueue (asserts no
  re-research).
- disallowed URL on a "done" row → dropped from `videos[]`.
- batch with a mix → one shared 15s window, not 15s × N.

**Unit — loop:** `collectVideos` folds tool-result `videos` into `final.videos`
and dedups (mirror the existing citations test).

**Unit — trigger:** `triggerOnDemandResearch` inserts pending + enqueues only for
missing/pending slugs; never throws.

**Component:** `InlineVideo` renders the `nocookie` iframe with the correct
`start` param and a working fallback link; renders nothing for an empty list.

**e2e (`e2e/`, mock LLM + real ephemeral Postgres):**
- Add a `gemini-mock` branch keyed on a Polish phrase (e.g. `pokaż film` /
  `film na technikę`) that emits a `fetch_exercise_videos` function call, then a
  final text. Seed a `done` `exercise_videos` row (direct insert / dev seed
  route) so the tool hits cache deterministically; assert the embedded iframe
  appears in chat and **survives a reload** (rehydrated from `metadata.videos`).
- The miss/poll/timeout path is timing-dependent → covered by unit tests, not
  e2e.

## Out of scope (possible follow-ups)

- App-wide retirement of the verification mechanism (verify route, "Potwierdź"
  button, `ADMIN_EMAILS` gating, `verified` column).
- Proactive pop-in / per-user notify-when-ready (explicitly rejected in favor of
  the 15s synchronous model).
- An on-demand **parallel research lane** that bypasses the per-user advisory
  lock to cut multi-exercise batch latency from ~45s toward ~10s. Noted as a
  latency optimization only; the 15s model degrades gracefully without it
  (unresolved ones just return `preparing`).
- Replacing the `/today` and `/plan` link-based `ExerciseVideoLink` with the
  embedded player.
```
