# Workbook A/B split + async compaction

- **Status:** DRAFT — approved in brainstorming 2026-06-30, pending spec review then implementation plan.
- **Author:** project author + Claude (brainstorming session).
- **Supersedes the relevant parts of:** the current workbook maintenance model (`workbook_rewrite` / `workbook_edit` tools, model-enforced "soft cap ~2k tokens" in `system.en.md:159`).

## 1. Problem

A prompt-size analysis (2026-06-30) of the prod trainer turn for a long-running real account
showed the recorded chat turn averages **~32k input tokens**, of which the
`[GOAL_WORKBOOK]` block was **~17k chars / ~4.9k tokens** — the single largest
*personal* contributor, and the only one that grows without bound.

Root cause: the workbook is an LLM-curated markdown document with two edit primitives
(`workbook_rewrite`, `workbook_edit`) and **no enforced compaction**. The only size
control is an advisory "soft cap" the model is told to honour and in practice ignores —
`close_day` keeps *appending* a new dated `## YYYY-MM-DD` block each day (duplicating
detail already in `plan_items.actual`) and almost never consolidates. The block is read
verbatim into every trainer turn, so cost grows roughly linearly with training days.

## 2. Goals / non-goals

**Goals**

- Bound the workbook's contribution to the trainer prompt with an enforced (if lazy) cap.
- Keep every trainer-authored observation immediately visible to the agent (no latency
  between writing a note and the agent seeing it).
- Preserve an append-only audit trail of everything the trainer ever wrote.
- Move compaction work off the chat path so it never adds latency to a user turn.
- Stay inside the existing GDPR region-pinning for health data.

**Non-goals**

- No `/workbook` UI changes. The workbook is the trainer's internal working memory; the
  existing URL-only renderer keeps showing part A as-is.
- No change to `user_profile`, charts, KB, or any other context block.
- No new scheduler/cron. The only compaction trigger is `append_note`.
- Not trying to make the cap *hard*. It is soft/eventual by design (see §8).

## 3. Design overview

The workbook becomes two parts:

- **A — curated narrative.** The well-managed markdown with established sections. Lives
  in `goal_workbook.markdown` (unchanged column). Written *only* by the compaction
  activity, never by the trainer directly.
- **B — append-only journal.** Timestamped notes the trainer writes via a single tool,
  `append_note`. Lives in a new `workbook_notes` table, one row per note.

A **watermark** (`goal_workbook.last_compacted_at`) divides B into *folded* notes
(`created_at <= watermark`, already integrated into A) and *live* notes
(`created_at > watermark`, not yet integrated). **Notes are never deleted** — the
watermark is the only thing that moves.

- The trainer sees **A + live notes** every turn. A new note is live the instant it is
  inserted, so it is visible on the next turn with zero extra machinery.
- When live-notes size exceeds `Y`, `append_note` enqueues an async **compaction job**
  that rewrites A to integrate the live notes (and prunes A to `≤ X`), then advances the
  watermark — so the folded notes drop out of the live view and the prompt shrinks back.

```
                      append_note(note)
                             │ INSERT row (created_at = now)
                             ▼
   workbook_notes ───────────────────────────────────────────
     [folded: created_at <= watermark]   [live: created_at > watermark]
                                          └────────────┬───────────┘
   goal_workbook.markdown (A) ───────────────┐         │ shown to trainer as
   goal_workbook.last_compacted_at (watermark)│         │ "## Dziennik (live notes)"
                                              ▼         ▼
   trainer prompt [GOAL_WORKBOOK] = A  +  rendered live notes

   if sum(len(live notes)) > Y  ->  enqueue compact_workbook (deduped)

   compact_workbook job (non-serialized, no exec lock):
     cutoff   = created_at of newest live note read
     newA     = LLM(GLM 5.2, sensitive-pinned)(A, live notes, taxonomy, cap X)
     tx: UPDATE goal_workbook SET markdown=newA, last_compacted_at=cutoff
         WHERE goal_id=? AND last_compacted_at = <old watermark>   -- optimistic guard
```

## 4. Data model

### 4.1 `goal_workbook` — add one column

```
last_compacted_at  timestamptz   -- the watermark; NULL means "never compacted"
```

A `NULL` watermark is treated as "epoch" for the live-notes filter
(`created_at > coalesce(last_compacted_at, 'epoch')`), so for a fresh goal every note is
live until the first compaction.

### 4.2 `workbook_notes` — new table (part B)

```
id          uuid           primary key default gen_random_uuid()
goal_id     uuid           not null            -- not FK'd, mirroring agent_jobs: notes
                                                --   survive goal archival for audit
created_at  timestamptz    not null default now()
note        text           not null
index on (goal_id, created_at)                  -- live-notes filter + ordering
```

Append-only. No update, no delete in normal operation.

### 4.3 Migration

- `drizzle-kit generate` for the column + table.
- Backfill: `UPDATE goal_workbook SET last_compacted_at = now()` for all existing rows.
  This treats each existing A as fully curated with zero live notes — current behaviour
  is preserved exactly on deploy, and the existing oversized A (e.g. the 17k-char one)
  shrinks to `≤ X` on its first note-triggered compaction.
- Optional one-shot: enqueue one `compact_workbook` per active goal at deploy so an
  over-cap A is pruned immediately rather than on the next note. The handler runs even
  with zero live notes when `len(A) > X` (see §6.3), so this works. Listed as optional;
  default is to let it happen lazily.

## 5. Trainer-facing surface

### 5.1 New tool: `append_note(note)`

`src/server/agent/tools/workbook.ts` (replacing the two removed tools):

- Params: `{ note: string }` (non-empty, Polish content).
- Requires an active goal (throws `no active goal` like the current tools do).
- Behaviour:
  1. `INSERT INTO workbook_notes (goal_id, note)` — `created_at` defaults to `now()`.
  2. Sum `length(note)` over **live** notes for the goal.
  3. If that sum `> Y_CHARS` enqueue a deduped `compact_workbook` job (see §6.2). Guard:
     when `LLM_PROVIDER=openrouter` and `OPENROUTER_MODEL_COMPACTION` is unset, skip the
     enqueue and `log.warn` (no point queuing a job that will fail-fast; notes simply
     accumulate). Under a gemini deploy the lane resolves to Gemini, so no env guard is
     needed there. Prod is OpenRouter, so the env must be set (§7.1).
  4. Return `{ ok: true }`.
- Audited centrally by the loop (`loop.ts:389/524`), like every other tool — no per-tool
  audit write.
- The trainer **no longer date-stamps notes manually**; `created_at` + the render prefix
  carry the timestamp.

### 5.2 Removed tools

`workbook_rewrite` and `workbook_edit` are deleted from `tools/index.ts`, the system
prompt, and their unit tests. The trainer can only append. (Net effect: removes ~970
chars of tool schema from every turn and lets the section-taxonomy guidance leave the
system prompt — see §9.)

### 5.3 Prompt view (`context.ts`)

`buildPreamble` currently renders `[GOAL_WORKBOOK]` as A only (`context.ts:499-501`).
It becomes:

```
[GOAL_WORKBOOK]
<A markdown verbatim, or "(pusty)">

## Dziennik (nowe notatki od ostatniej kompaktacji)
[2026-06-30 14:23 Wt] <note>
[2026-06-30 18:05 Wt] <note>
...
```

- Live notes are fetched via a new `listLiveWorkbookNotes(goalId, watermark)` query,
  ordered oldest-first, each prefixed with `formatLocalTime(created_at)` per the CLAUDE.md
  time-locale convention.
- When there are no live notes the `## Dziennik` block is omitted.
- Both the chat path and `close_day` see the same A + live notes (the builder is shared).

## 6. Compaction job

### 6.1 Job type — non-serialized

`compact_workbook` is added as a **non-serialized** job type: it is absent from
`isSerializedType()` in `runner.ts:36`, so it runs via `dispatchWithHeartbeat` **without
acquiring the per-user exec lock** — exactly like `exercise_research`. It therefore:

- runs concurrently with chat/close_day and **never blocks a user turn**;
- still gets the heartbeat, `TURN_MAX_MS` watchdog, recovery sweep, and
  `agent_jobs`/`agent_job_events` audit trail of the durable runner.

A new branch in `dispatchJob` (`runner.ts`) calls the handler and `markJobDone`.

### 6.2 Enqueue + dedup

`enqueueCompactWorkbook({ userId, goalId })` in `jobs/enqueue.ts`, mirroring
`enqueueCloseDay`: a new `findActiveCompactionJob(goalId)` query returns an existing
`pending|running` `compact_workbook` for the goal; if present, reuse it instead of
enqueuing a second. This bounds churn to at most one queued compaction per goal at a time.

### 6.3 Handler algorithm (`jobs/handlers/compact-workbook.ts`)

Race-safe by construction via the cutoff watermark:

1. Read the goal's `markdown` (A) and `last_compacted_at` (old watermark).
2. Read live notes: `created_at > coalesce(old_watermark, 'epoch')`, oldest-first.
3. `cutoff = ` the `created_at` of the **newest live note read** (not `now()`), so the
   watermark only ever advances past notes we actually read.
4. **No-op guard:** if there are no live notes **and** `len(A) <= X_CHARS`, mark done and
   return (nothing to integrate, A already within cap).
5. Spend gate: `assertLlmAllowed(userId)` — if over budget, `markJobDone` and return
   (idempotent: notes stay live, a later append re-triggers). No partial write.
6. LLM rewrite (§7): `newA = compact(A, liveNotes, userProfile)`.
7. Persist with an **optimistic guard** in one statement:
   ```sql
   UPDATE goal_workbook
     SET markdown = :newA, last_compacted_at = :cutoff, updated_at = now()
     WHERE goal_id = :goalId AND last_compacted_at IS NOT DISTINCT FROM :old_watermark
   ```
   If it updates 0 rows, a concurrent compaction already advanced the watermark — log and
   return without retrying (the other run won; this run's `newA` is stale).
8. `markJobDone`.

**Why this is race-safe:** any note inserted while the LLM call is in flight has
`created_at > cutoff`, so it stays live (visible to the trainer, eligible for the next
compaction) and is never folded-but-lost. Two concurrent compactions can't both commit
because of the optimistic watermark guard. Because notes are never deleted, even a
double-fold (impossible given dedup + the guard, but worst case) would only duplicate
content in A, which the next compaction rewrites away — never data loss.

## 7. Compaction model, lane, and prompt

### 7.1 Model / lane — new `compaction` lane

Extend `Lane` in `registry.ts` to `'sensitive' | 'nonpersonal' | 'compaction'` and add:

```ts
if (lane === 'compaction') {
  return buildProvider(process.env.LLM_PROVIDER ?? 'gemini', {
    openrouterModelEnv: 'OPENROUTER_MODEL_COMPACTION',  // requireEnv -> throws if unset
    pinRouting: true,                                   // same sensitive US/EU pin
  });
}
```

- **Required, no fallback:** `buildProvider` uses `requireEnv(opts.openrouterModelEnv)`
  (`registry.ts:110`), so an unset `OPENROUTER_MODEL_COMPACTION` throws under
  `LLM_PROVIDER=openrouter` and the job fails loudly. There is deliberately no fallback to
  the trainer model. `append_note` avoids queuing when the env is unset (§5.1.3), so the
  failure only ever surfaces if the env is removed after a job is already queued.
- **Region pinning preserved:** `pinRouting: true` reuses `sensitiveProviderRouting()`
  (`only:[fireworks,deepinfra,together]`, `data_collection:'deny'`), so the workbook
  (Art. 9 health data) never leaves the US/EU no-train allow-list — even though GLM is a
  China-origin model, it is served from a pinned US host.
- **Impl-time risk to verify:** confirm `z-ai/glm-5.2` (or chosen id) is actually offered
  by a pinned host. If not, widen the `only` allow-list to other US/EU hosts that serve it
  — for this lane only, never dropping `data_collection:'deny'`. Set
  `OPENROUTER_MODEL_COMPACTION` in the prod host `.env` as part of the deploy.

### 7.2 Cost + spend gate

The handler calls the provider with `recordLlmCall(..., source: 'compact_workbook')`, so
the call appears in `llm_calls` and `/admin/usage`. OpenRouter passes its `costUsd`
override (per the cost.ts gotcha), so no GLM pricing row needs hardcoding. The
`assertLlmAllowed` check in §6.3.5 keeps compaction under the same kill-switch + global +
per-user budget gates as every other call.

### 7.3 Compaction prompt (`prompts/compaction.en.md`)

A single-shot generation (no tools): call `getProvider('compaction').streamTurn` with the
compaction system prompt + a user message carrying the inputs, and collect the final text
as the new A. English instructions, Polish output. The prompt **owns the section
structure** — the trainer no longer knows it.

Inputs supplied to the prompt:

- **Current A** (may be empty for a new goal).
- **Live notes**, dated, oldest-first.
- **`[USER_PROFILE]`** as read-only context, with a note on how it is used: the dossier is
  the durable *cross-goal* record; A is the *per-goal* narrative. The compactor must not
  duplicate profile content into A, and should keep A focused on goal-specific
  tactics/progression/reasoning.

Instructions (summarised — exact copy written during implementation):

- Produce the full rewritten **A only** (raw markdown, no fences, no commentary).
- Maintain the section taxonomy: `## Aktualny stan`, `## Kontekst użytkownika`,
  `## Stosowana metodyka`, `## Lekcje`, `## Otwarte hipotezy`, `## Aktywne wykresy`.
- Integrate durable content from the live notes into the right sections; consolidate and
  condense older day-by-day entries into progression summaries; drop transient day-noise
  (mood, weather, one-off scheduling) that has no lasting coaching value.
- Keep date-stamps on lessons (`## YYYY-MM-DD (Wd)` or inline) where the date matters.
- Stay within ~`X` tokens. If the input is large, prefer summarising older material over
  dropping recent material.
- Polish content; English technical terms (RPE, WCU, …) stay English.

## 8. Caps + constants

New constants module (e.g. `src/server/workbook/caps.ts`):

```ts
// Char-based proxies for the token soft-caps, using the measured ~3.5 chars/token
// for this mixed EN-prompt + PL-content stream.
export const A_CAP_CHARS = 7000;  // part A, ~2k tokens
export const B_CAP_CHARS = 3500;  // live notes (part B), ~1k tokens  -> compaction trigger
```

- `A_CAP_CHARS` is what the compaction prompt targets and the §6.3.4 no-op guard checks.
- `B_CAP_CHARS` is the `append_note` trigger threshold (sum of live-note lengths).
- Both are soft/eventual: the cap is only enforced when a compaction actually runs. If a
  compaction is skipped (over budget, env unset) or fails, live notes accumulate and the
  prompt grows until the next successful compaction — acceptable by design.

**Post-deploy verification target:** `[GOAL_WORKBOOK]` (A + live notes) should settle at
`≤ ~3k tokens` (X + Y) in steady state, down from the ~4.9k tokens measured pre-change.
Verify against `llm_calls.in_tokens` for `source IN ('chat','close_day')` after a few days
of normal use.

## 9. System prompt changes (`prompts/system.en.md`)

- **Tools section:** drop `workbook_rewrite` and `workbook_edit`; add `append_note(note)`
  — "record a durable, goal-specific observation or coaching decision; it is timestamped
  automatically and visible to you until folded into the curated narrative."
- **`[GOAL_WORKBOOK]` description (line ~159):** drop the section taxonomy and the
  "soft cap ~2k tokens; prune/consolidate" line (both now owned by the compaction prompt).
  Describe it as: the curated narrative (A) plus your recent un-folded notes (B); you
  extend it only by appending notes.
- **`close_day` step (b) (line ~104):** "write a dated summary into the workbook
  (`workbook_edit` preferred…)" → "append a dated summary via `append_note`".
- **Onboarding step 5 (line ~300):** "Seed the workbook with `workbook_rewrite`…" →
  "record the initial state, methodology, and open hypotheses via `append_note`" (the
  first compaction builds the structured A from those notes).
- **Date-stamp rule (lines 18, 276):** keep for KB/journal; clarify that `append_note`
  content is auto-dated so the trainer need not prefix workbook notes manually.

## 10. Concurrency + failure analysis

- **Note during compaction:** survives (live, `created_at > cutoff`). §6.3.
- **Two compactions race:** optimistic watermark guard lets exactly one commit. §6.3.7.
- **Compaction crashes mid-job:** no watermark advance (the tx never committed), notes
  stay live, recovery sweep re-queues or a later append re-triggers. Idempotent.
- **Over budget / kill switch:** §6.3.5 marks done without writing; notes accumulate.
- **`OPENROUTER_MODEL_COMPACTION` unset:** `append_note` doesn't enqueue (logs a warning);
  any already-queued job fails loudly. Notes accumulate; prompt grows. Ops must set the
  env in prod `.env`.
- **Trainer reads stale A:** harmless — A + live notes always together cover the full
  picture; compaction only moves content from the live section into A.

## 11. Testing (all host-side, mocked LLM/DB per project rules)

- `append_note`: inserts a row; enqueues compaction when live size crosses `B_CAP_CHARS`;
  does **not** enqueue below threshold; dedups against an active compaction; skips enqueue
  + warns when the env is unset; throws without an active goal.
- `listLiveWorkbookNotes` / live-size sum: respects the watermark (folded notes excluded,
  `NULL` watermark = all live).
- `context.ts`: `[GOAL_WORKBOOK]` renders A + dated live notes; omits `## Dziennik` when
  none; time prefixes match `formatLocalTime`.
- Compaction handler (mock provider): cutoff = newest-read note's `created_at`; a note
  inserted "during" the LLM call (created after cutoff) stays live; optimistic guard
  aborts on a changed watermark; no-op when no live notes and A within cap; spend-gate
  short-circuit writes nothing.
- `runner.ts`: `compact_workbook` is non-serialized (runs without the exec lock); a
  `dispatchJob` branch exists; unknown-type guard unaffected.
- `registry.ts`: `getProvider('compaction')` pins routing and throws when
  `OPENROUTER_MODEL_COMPACTION` is unset under `LLM_PROVIDER=openrouter`.
- Trainer mock (`providers/mock.ts` + `gemini-mock.ts`): keep in sync — the `close_day`
  prompt now drives `append_note` instead of `workbook_edit`; update the keyword dispatch
  so it doesn't collide (see the close_day mock-branch gotcha in CLAUDE.md).
- e2e: an `append_note` round-trips and the note shows in the next turn's context. (Seed
  via a dev route rather than driving the agent, per the e2e gemini-mock staleness memory.)

## 12. Files touched (anticipated)

- `src/server/db/schema.ts` — `last_compacted_at` column + `workbook_notes` table.
- `drizzle/` — generated migration (+ backfill statement).
- `src/server/db/queries.ts` — `appendWorkbookNote`, `listLiveWorkbookNotes`,
  `liveWorkbookNoteChars`, `foldWorkbook` (optimistic update), `findActiveCompactionJob`.
- `src/server/agent/tools/workbook.ts` — replace rewrite/edit with `append_note`.
- `src/server/agent/tools/index.ts` — re-register tools.
- `src/server/agent/context.ts` — A + live-notes rendering.
- `src/server/agent/prompts/system.en.md` — tool list, workbook description, close_day,
  onboarding.
- `src/server/agent/prompts/compaction.en.md` — new compaction prompt.
- `src/server/jobs/enqueue.ts` — `enqueueCompactWorkbook`.
- `src/server/jobs/handlers/compact-workbook.ts` — new handler.
- `src/server/jobs/runner.ts` — non-serialized dispatch branch.
- `src/server/llm/registry.ts` — `compaction` lane.
- `src/server/workbook/caps.ts` — `A_CAP_CHARS`, `B_CAP_CHARS`.
- `.env.example` / prod host `.env` — `OPENROUTER_MODEL_COMPACTION`.
- Tests across the above.

## 13. Out of scope / future

- `/workbook` UI changes (explicitly not needed; internal trainer surface).
- Pruning the folded-notes audit log (`workbook_notes` grows forever; cheap text rows at
  n=1, revisit only if it ever matters).
- A hard cap or a periodic revalidation sweep (deliberately omitted; cap is soft/eventual).
- Wiring the `nonpersonal` lane (unrelated).
