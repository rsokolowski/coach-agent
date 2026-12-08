# Durable Turns — End-State Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the complete durable-agent-turns end state from `docs/superpowers/specs/2026-06-22-durable-agent-turns-design.md`, with all §16 fixes and the 2026-06-23 resolved decisions, as ONE coherent architecture. Phase 1 (resumable stream protocol) and the additive schema columns are already merged to `main`; this plan covers everything else.

**Deploy model (from the author, 2026-06-23):** *No piecemeal deploys.* This whole effort ships in a single deploy at the end. Therefore: **no throwaway interim scaffolding** (no interim advisory lock). Build the real end-state shape directly. Optimize for end-state quality and consistency, not for intermediate deployability.

**Architecture (end state):**
- A chat turn **is** an `agent_jobs` row (`type='chat_turn'`, `role='chat'`), executed on the **runner**, never in-request. `POST /api/chat` becomes a thin **ack**: gate (budget, one-active-turn), persist user message + `chat_turn` row in one tx, return `turnId`. The client tails the Phase-1 resumable stream (`/api/turns/{id}/stream`) and reconciles the final by `turn_id`.
- One-active-turn per user is the DB partial unique index scoped to `type IN ('chat_turn','close_day')` (`exercise_research` exempt). `close_day` enqueue becomes one-active-per-user. This makes the index load-bearing for chat the moment chat creates rows — no inert window, because we don't ship midway (resolves §16 M3 by construction).
- Exactly-once under recovery: timer-driven heartbeat/lease, periodic recovery + pending-watchdog, `TURN_MAX_MS`, clear-events-on-re-claim, **attempt-guarded** terminal writes, `turn_id`-keyed assistant upsert, superseded-attempt cost exclusion, idempotent `proactive_chat_message`.
- Reply-at-`final` (no `message_delta` streaming — resolved decision); live transcript = tool chips + final, as today. Connection latency via `LISTEN/NOTIFY` (runner claim signal + stream tail).
- `close_day` collapses onto the unified turn (keeps `role`, adds `turn_id` + presentation flags). Delivery unchanged (proactive poller + push), now with push-on-completion wired.

**Tech Stack:** Next.js 16 route handlers (`runtime='nodejs'`), Drizzle/pg, the existing job runner (`src/server/jobs/runner.ts`), `runAgent` (`src/server/agent/loop.ts`), Postgres `LISTEN/NOTIFY`, Vitest host-side (mocked DB/LLM).

## Global Constraints

Bind every task; copy verbatim into reviewer dispatches.

- **Single coherent end state, no interim throwaway.** Do not add a stopgap chat lock or a dual permanent code path. The one exception is a **cutover kill-switch** env flag (`DURABLE_CHAT_TURNS`, default depends on stage — see Stage C) so the single end-deploy can fall back if the runner path misbehaves; it is removed after the deploy proves out, not a permanent fork.
- **Resolved decisions (2026-06-23) are binding** (spec §14 "Resolved 2026-06-23"): chat vs running `close_day` → **reject/block, not queue** (stale-intent); `message_delta` **not streamed** (chips + reply-at-`final`); fix the fork bug via the real architecture; `LISTEN/NOTIFY` for latency; index scope `chat_turn`+`close_day`, `exercise_research` exempt.
- **Lock = design Z.** (1) Index `CREATE UNIQUE INDEX agent_jobs_one_active_per_user ON agent_jobs(user_id) WHERE status IN ('pending','running') AND type = 'chat_turn'` — fork prevention only; creates trivially clean (no `chat_turn` rows exist; no data-compliance step). (2) **Per-user execution serialization** = a session-scoped `pg_advisory_lock(hashtext(user_id))` the runner acquires before executing a `chat_turn`/`close_day` and releases on terminal (`exercise_research` does NOT take it). (3) **Chat-vs-`close_day`** = an ack-level check (reject chat if an active `close_day` exists). `close_day` enqueue is UNCHANGED.
- **`role` is kept and load-bearing** (spec §10): chat passes `role:'chat'`; it gates `send_user_message`, the reply protocol, and the tool guards. Do **not** flatten it into presentation.
- **Idempotency is exhaustive** (spec §7 / §16 M1): every INSERT-style mutation tool must be safe under re-run. `proactive_chat_message` keyed by `turn_id`. Audit `kb` note creation, workbook appends, and the assistant `chat_messages` upsert.
- **Attempt-guarded terminal writes** (§16 M2): `markJobDone`/`markJobFailed`/event-append guard on `(id, attempt)`; a superseded attempt's write is a no-op. One clock (DB `now()`), not `new Date()`.
- **Reply-at-`final` / no deltas** (§16 Md2): the runner persists events `tool_use | tool_result | final | error` to the log; do NOT persist `message_delta` to the durable log or render delta text. Remove the now-dead delta-suppression plumbing.
- Conventions: `@/...` imports; `runtime='nodejs'`; TS strict + `noUncheckedIndexedAccess`; Polish UI strings only in `messages/pl.json`; mock LLM/DB at the module boundary in tests; every mutation tool appends to `agent_audit`; commit per task with a scoped prefix (`db:`/`agent:`/`chat:`/`infra:`).
- Tests are host-side, mocked; e2e (`pnpm test:e2e`) covers the cutover behaviors with the mock LLM.

## Stage roadmap (dependency order)

Each stage is a set of SDD tasks (implementer → review → fix). Stages are sequenced by dependency; the whole thing merges as one body of work, deployed once.

- **Stage A — DB foundation + lock (design Z) — ✅ COMPLETE.** `chat_turn` job type + runner dispatch stub (A1, done); `chat_turn`-only unique index (A3, done — trivially clean, no data-compliance); **per-user session-scoped execution advisory lock** held by the runner for `chat_turn`/`close_day` execution (A-LOCK, done). **No `close_day` enqueue change** (Z leaves it unchanged — A2 dropped). **A4 (`LISTEN/NOTIFY`) moved to Stage C** — it's latency-only and unwired until the ack route exists, so it's built with its consumer. The ack-level `close_day` check also lives in Stage C's ack route.
- **Stage B — Exactly-once / recovery (§7, §16 M1/M2/Md5/Md7).** Timer-driven heartbeat + lease; periodic recovery sweep + pending-age watchdog; `TURN_MAX_MS`; `attempt` increment + clear-events-on-re-claim; attempt-guarded terminal writes; `turn_id`-keyed assistant upsert; `llm_calls(turn_id,attempt)` + superseded-attempt budget exclusion; `proactive_chat_message` + INSERT-tool idempotency audit.
- **Stage C — Chat on the runner (the core cutover).** `runAgent` runnable as a `chat_turn` job (role:'chat'); the ack route (gates + tx + `turnId`); runner terminal handling (assistant upsert + post-run `cta`, moved from the request); `NOTIFY` claim signal; chat-priority claiming; `DURABLE_CHAT_TURNS` kill-switch.
- **Stage D — Client wiring.** `ChatPanel` consumes the Phase-1 `useTurnStream` for chat turns (tool chips live, reply-at-final, reconcile-by-`turn_id`); composer lock from running-turn state (`chat_turn`+`close_day`); `409 busy`/budget reject UX (text preserved); `NOTIFY`-driven stream tail (§16 Md1).
- **Stage E — close_day collapse + delivery (§10/§11/§16 Md4).** `close_day` onto the unified turn (`turn_id` + presentation flags, role kept); push-on-completion; `[UNCLOSED_DAYS]`/proactive paths unchanged.
- **Stage F — cleanup + flag removal.** Remove dead `message_delta` plumbing; error-terminal path (failed → no coach row, retry affordance, composer unlock); retire `/api/jobs/[id]/stream` once consumers migrate; remove the in-request chat fallback after e2e proves the runner path; full e2e pass.

Stages B and A are independent and can be built in either order; C depends on A+B; D depends on C; E depends on C+B; F is last.

---

## Stage A tasks (detailed)

### Task A1: Add `chat_turn` job type + runner dispatch placeholder

**Files:**
- Modify: `src/server/db/queries.ts` (`enqueueJob` type union)
- Modify: `src/server/jobs/runner.ts` (`processOneJob` dispatch)
- Test: `tests/server/jobs/runner.test.ts`

**Interfaces:**
- Produces: `enqueueJob({type:'chat_turn'|'close_day'|'exercise_research'|'manual', ...})`; the runner recognizes `'chat_turn'` (handler arrives in Stage C — for now a clearly-marked `throw new Error('chat_turn handler not yet wired')` guarded so it cannot be reached before Stage C, OR a no-op that marks failed with a TODO; reviewer must confirm it can't silently swallow a real chat turn).

- [ ] **Step 1 (test):** add a runner test asserting an enqueued `chat_turn` is dispatched to the chat handler path (mock the handler) — RED.
- [ ] **Step 2:** extend the `enqueueJob` union to include `'chat_turn'`; add the dispatch branch in `processOneJob` calling a `runChatTurn(job)` handler imported from a new `src/server/jobs/handlers/chat-turn.ts` (Stage C fills it; for A1 it throws a typed "not wired" error that the test asserts is unreachable in normal flow).
- [ ] **Step 3:** GREEN; `pnpm test`; commit `agent: register chat_turn job type + runner dispatch (handler in Stage C)`.

### Task A3: The `chat_turn`-only unique index

**Files:**
- Modify: `src/server/db/schema.ts` (add the partial unique index to `agentJobs`)
- Test: assert (via the generated migration inspection) that the diff is exactly the one index.

**Design:** add
`CREATE UNIQUE INDEX agent_jobs_one_active_per_user ON agent_jobs(user_id) WHERE status IN ('pending','running') AND type = 'chat_turn'`. Because no `chat_turn` rows exist yet, it **creates trivially clean — no reconcile / data-compliance step** (prod checked read-only 2026-06-23: 0 active serialized rows, 0 violations). Drizzle expresses a partial unique index via `uniqueIndex(...).on(t.userId).where(sql\`...\`)`.

- [ ] Steps: add the index in `schema.ts` → `pnpm db:generate` (inspect: exactly one `CREATE UNIQUE INDEX ... WHERE status in ('pending','running') and type = 'chat_turn'`, nothing else) → `tsc` + suite → commit `db: add chat_turn-only one-active-chat unique index (fork lock)`.

### Task A-LOCK: per-user session-scoped execution advisory lock in the runner

**Files:**
- Create: `src/server/jobs/exec-lock.ts` (acquire/release helpers on a dedicated pg connection)
- Modify: `src/server/jobs/runner.ts` (`processOneJob`: hold the lock around `chat_turn`/`close_day` execution via `try/finally`)
- Test: `tests/server/jobs/exec-lock.test.ts` + a runner test

**Design (the hard no-concurrent-execution guarantee — §6.1 mechanism 2):** for a `chat_turn` or `close_day` job, the runner acquires `pg_try_advisory_lock(hashtext(user_id))` (**session-scoped**) on a **dedicated connection checked out from the pool for the job's lifetime** (NOT the shared `db` client). If it cannot acquire (another worker holds it), the job is **skipped this tick** (left `pending`, retried on a later claim). On terminal — done OR failed OR throw — a `finally` runs `pg_advisory_unlock(...)` and releases the connection back to the pool. On a worker crash the connection drops and the lock **auto-releases**, so recovery (Stage B) can re-claim. `exercise_research` does **NOT** take the lock (exempt — runs concurrently — §14). In the current single-process runner the lock is contention-free but correct; it makes the guarantee hold under any future multi-worker topology. (The existing transaction-scoped `pg_try_advisory_xact_lock` in `claimNextJob` is superseded for serialized types; retaining it is harmless.)

- [ ] Steps: TDD the lock helper (mock pg: `tryAcquire` true/false; `release` called on terminal AND on throw via `finally`); wire into `processOneJob`; tests assert (a) a 2nd same-user serialized job is skipped while the lock is held, (b) the lock is released on both success and failure, (c) `exercise_research` bypasses the lock; `tsc` + suite; commit `agent: per-user session execution lock — no concurrent chat_turn/close_day flows (design Z)`.

### Task A4: `LISTEN/NOTIFY` channel plumbing (claim signal foundation)

**Files:**
- Create: `src/server/jobs/notify.ts` — `notifyTurnEnqueued(userId)` (server `pg_notify` on a `turn_enqueued` channel) + a `listenForTurns(onNotify)` the runner subscribes to.
- Modify: `src/server/jobs/runner.ts` to wake the claim loop on NOTIFY (in addition to the poll).
- Test: `tests/server/jobs/notify.test.ts` (mock pg; assert notify payload + that a notify triggers an immediate claim attempt).

**Design:** keep the 2 s poll as the floor; NOTIFY just collapses claim latency to ~ms. One pooled `LISTEN` connection held by the runner process (separate from the query pool). Used by Stage C's ack and Stage D's stream tail.

- [ ] Steps: TDD notify/listen; wire runner wake; commit `infra: LISTEN/NOTIFY turn-enqueued signal for low claim latency`.

---

## Stage B tasks (detailed) — exactly-once / recovery (applies to the existing job system; chat-specific exactly-once lands in Stage C)

### Task B1: Timer-driven heartbeat + lease-based recovery + periodic sweep

**Files:** `src/server/jobs/runner.ts` (heartbeat around dispatch; periodic sweep in the tick), `src/server/db/queries.ts` (`bumpHeartbeat`, rewrite `recoverStuckJobs`), `src/server/jobs/recover.ts`, tests.

**Design (§7, §16 Md7/Md5):**
- Constant `TURN_HEARTBEAT_MS = 15_000`, `RECOVERY_STALE_MS = 90_000`. Add to a shared constants spot.
- In `processOneJob`, while a job runs, a **`setInterval` (wall-clock, NOT loop-driven)** calls `bumpHeartbeat(jobId)` (`UPDATE agent_jobs SET heartbeat_at = now() WHERE id = $1`) every `TURN_HEARTBEAT_MS`. `clearInterval` in the same `finally` as the lock release. A long single tool call must keep heartbeating (so liveness ≠ loop progress).
- `claimNextJob` sets `heartbeat_at = now()` at claim (so a just-claimed job isn't immediately stale).
- Rewrite `recoverStuckJobs`: reset `running` jobs whose `heartbeat_at < now() - RECOVERY_STALE_MS` (fallback to `started_at` when `heartbeat_at IS NULL`) back to `pending`. Returns count.
- Call `runRecoverySweep` on the runner tick every N ticks (e.g. every 30 s of wall-clock), not just at boot.
- Keep `RECOVERY_STALE_MS` independent of any per-type `TURN_MAX_MS` (the timer-driven heartbeat decouples them — Md7).

**Tests:** heartbeat bumps while a (mock) job runs and stops after; a stale-heartbeat running job is recovered; a fresh-heartbeat long job is NOT recovered; periodic sweep fires off the tick.

### Task B2: `TURN_MAX_MS` watchdog

**Files:** `src/server/jobs/runner.ts` (abort a turn exceeding wall-clock), `src/server/agent/loop.ts` (accept an `AbortSignal`), tests.

**Design:** `TURN_MAX_MS` (config; 120 s chat default, higher for video later). A `setTimeout`/`AbortController` aborts `runAgent` if it neither completes nor is terminal within budget → mark the job `failed` with a clear error. Must be `< RECOVERY_STALE_MS` of a healthy worker is moot now (heartbeat is timer-driven) — but still bound the worst case so the lock always releases. The lock-release `finally` (Stage A) guarantees the user isn't wedged.

**Tests:** a hung job (mock handler that never resolves) is aborted at `TURN_MAX_MS` → `failed` + lock released.

### Task B3: `attempt` model — increment on re-claim, clear prior events, attempt-guarded terminal writes (M2)

**Files:** `src/server/db/queries.ts` (`claimNextJob` bumps `attempt` + clears prior `agent_job_events`; `markJobDone`/`markJobFailed`/`appendJobEvent` guard on `(id, attempt)`; `requeueJob` bumps `attempt`), tests.

**Design (§7, §16 M2):**
- `claimNextJob`: on (re-)claim, `attempt = attempt + 1`, and `DELETE FROM agent_job_events WHERE job_id = <id>` (a re-claim only happens pre-terminal → safe to discard partial transcript; restores clean replay).
- `markJobDone`/`markJobFailed`: `... WHERE id = $1 AND attempt = $2` — a superseded attempt's terminal write is a no-op. Use **DB `now()`** for `completed_at` (unify the clock — the M2 note).
- `appendJobEvent`: include `attempt`-guard so a zombie old attempt can't append into the new attempt's log (pass the claim's attempt through `processOneJob`).
- `requeueJob` (from A-LOCK): also bump `attempt` (the A-LOCK Stage-B minor).

**Tests:** re-claim bumps attempt + clears events; a `markJobDone` with a stale attempt is a no-op; `appendJobEvent` from a stale attempt doesn't write.

### Task B4: Idempotent `proactive_chat_message` + INSERT-tool idempotency audit (M1)

**Files:** `src/server/agent/tools/proactive-chat.ts` (dedupe key), `src/server/db/schema.ts` (a partial unique index or a dedup column on `chat_messages` for proactive rows), an audit note for other INSERT-style tools, tests.

**Design (§7, §16 M1):**
- `proactive_chat_message` is `close_day`'s user-visible output; a recovered re-run currently **duplicates** it. Make it idempotent under re-run by keying on the **job id** (stable across re-claims — available now, no `turn_id` needed yet): add a nullable `chat_messages.source_job_id uuid` and a partial unique index `WHERE source = 'proactive' AND source_job_id IS NOT NULL`; the tool upserts/`onConflictDoNothing` on it. The `install_pwa` CTA count must also be recomputed safely (read-after-insert, or tolerate the dedup).
- **Audit** the other INSERT-style mutation tools (KB-note creation, workbook appends) for re-run duplication; fix any that aren't naturally idempotent, or document why they're safe. Append findings to the report.

**Tests:** a second `proactive_chat_message` for the same job id is a no-op (no duplicate row); the CTA logic doesn't double-fire.

## Stage C tasks (detailed) — chat on the runner (the cutover; behind `DURABLE_CHAT_TURNS`)

Build the runner-side pieces first (inert until the ack switches over), then the ack route behind the flag.

### Task C1: `chat_messages.turn_id` assistant-upsert key (schema + query)

**Files:** `src/server/db/schema.ts` (partial unique index on `turn_id` for assistant rows), `src/server/db/queries.ts` (`upsertAssistantTurnMessage`), tests.

**Design:** the runner's terminal handler must write the assistant reply **once per turn**, idempotent under re-run. Add partial unique index `chat_messages_assistant_turn_uq ON chat_messages(turn_id) WHERE role = 'assistant' AND turn_id IS NOT NULL` (creates clean — all existing rows NULL). `upsertAssistantTurnMessage({turnId, userId, goalId, content, metadata})` inserts with `onConflictDoUpdate` on that index (a re-run replaces, never duplicates — §7). Migration is column-already-exists + index only.

- [ ] TDD the upsert (second call same turn_id → 1 row, content replaced); migration shape; commit `db: assistant turn_id upsert key (one reply per turn, idempotent)`.

### Task C2: `runChatTurn` handler — run the chat turn on the runner

**Files:** `src/server/jobs/handlers/chat-turn.ts` (replace the stub), maybe `src/server/agent/chat-turn-input.ts` (build the agent input from the job payload — adapt the logic currently in `src/app/api/chat/route.ts`), tests.

**Design:** `runChatTurn(job)` reads `job.payload` (`message`, `goalId`, `photoIds?`, `formAnswers?`, `exerciseContext?`, `role:'chat'`), builds the `runAgent` input (reuse the chat route's context build — photo descriptions, exerciseContext prepend), runs `runAgent({...role:'chat', signal})`, **appends every event to the durable log** via `appendJobEvent(job.id, job.attempt, ...)` (NOT `message_delta` — reply-at-`final`, the resolved Md2 decision; persist `tool_use`/`tool_result`/`final`/`error`). On the loop's `final`: compute the **post-run `cta`** (the comeback/notifications logic currently in `route.ts:280-291`) and `upsertAssistantTurnMessage({turnId: job.id, ..., metadata: finalMetadata})`. `dispatchJob` then `markJobDone(job.id, job.attempt)`. Keep `role:'chat'` load-bearing (§10): tool guards, the reply protocol. **This file is NOT wired to any ack yet** — nothing enqueues `chat_turn` until C3, so it's inert/tested-only.

- [ ] TDD with a mocked `runAgent` (assert events appended with attempt; assistant upsert by turn_id; cta computed); commit `agent: runChatTurn — run a chat turn on the runner (role:chat, durable events, turn_id reply)`.

### Task C3: the ack route — `POST /api/chat` → ack, behind `DURABLE_CHAT_TURNS` (the cutover)

**Files:** `src/app/api/chat/route.ts` (branch on the flag), `src/server/jobs/notify.ts` (NOTIFY — the deferred A4), `src/server/jobs/runner.ts` (wake on NOTIFY + chat-priority claim), tests.

**Design (§5, §8):** when `DURABLE_CHAT_TURNS` is on, `POST /api/chat` becomes an **ack**: gate (a) `isTrainerOverBudget` → `200 {rejected:'budget', message}`; gate (b) **active `close_day`?** (query — the design-Z chat-vs-close_day block) → `409 {rejected:'busy'}`, AND the `chat_turn` unique index makes a concurrent 2nd chat fail → `409`; then **one tx**: insert user `chat_messages` (with `turn_id`) + insert `chat_turn` `agent_jobs` row (pending, payload, role:'chat'); `pg_notify` the runner; return `200 {turnId}`. When the flag is OFF, the current in-request streaming path is unchanged (the fallback). Add `LISTEN/NOTIFY` so the runner claims in ms (the deferred A4); chat-priority claiming (claim `chat_turn` before background types when both pending). The client still consumes the OLD path until Stage D — so C3 ships the ack but the DEFAULT flag stays OFF until D wires the client; this keeps the live path on the proven in-request flow until the whole cutover is ready.

- [ ] TDD the ack (gates, tx, 409/budget shapes, NOTIFY fired); flag-off path unchanged; commit `chat: ack route + LISTEN/NOTIFY + chat-priority claim (behind DURABLE_CHAT_TURNS)`.

## Stage D tasks (detailed) — client wiring (the user-facing cutover; OFF path keeps today's client)

The client follows the server by branching on the `POST /api/chat` response shape — JSON `{turnId}`/`{rejected}` (ack path) vs `text/event-stream` (current in-request path). No separate client flag needed; flipping the server flag flips the client.

### Task D1: client consumes the ack + resumable turn stream

**Files:** `src/ui/chat/chatClient.ts` (branch on response type; ack → open the turn stream), `src/ui/chat/useChatStream.ts` (wire `useTurnStream` from Phase 1), `src/ui/chat/ChatPanel.tsx` (render the tailed turn), tests.

**Design:** in the send path: `POST /api/chat`; if the response is `application/json`:
- `{turnId}` → open `/api/turns/{turnId}/stream` via the Phase-1 `useTurnStream`/`runResumableTurnStream` (reconnect-with-cursor + dedupe already built); render `tool_use`/`tool_result` chips live and the reply on the enriched `final` (reply-at-`final` — no delta text); on terminal, **reconcile by `turn_id`** against history so the final isn't double-rendered (live bubble vs the persisted `chat_messages` row); **reset the live transcript on an `attempt` bump** (Md3 — the stream frames carry it once Phase 1's reset hook is wired).
- `{rejected:'budget', message}` → render the coach message (as today's budget give-up).
- `{rejected:'busy'}` / 409 → D2's reject UX.
If the response is `text/event-stream` → consume exactly as today (the OFF path, unchanged).

- [ ] TDD the response-branch + turn-stream consumption (mock fetch returning JSON ack then a stream; assert chips + final reconciled by turn_id, no double-render, attempt-reset); OFF path unchanged; commit `chat: client consumes ack + resumable turn stream (behind server flag)`.

### Task D2: composer lock + reject UX

**Files:** `src/ui/chat/ChatPanel.tsx` (composer disabled while a turn is in flight), `src/ui/jobs/useRunningJobs.ts` (include `chat_turn`), `src/app/api/jobs/running/route.ts` (add `chat_turn` to the running-types filter), reject handling, tests.

**Design (§6):** generalize `useRunningJobs`/`/api/jobs/running` to report an in-flight `chat_turn` (today filters to `['close_day']`). The composer is disabled from send until the turn is terminal (driven by the running-turn signal + the live stream's terminal). On a `409 busy`/budget reject the client **must restore the user's typed text** (don't clear the input until a `turnId` is in hand — §6.4). On reopen, lock state derives from server turn state (a running `chat_turn` → locked + resumable spinner).

- [ ] TDD the composer-lock-from-running-state + reject-restores-text; commit `chat: composer lock from running-turn state + reject-preserves-text UX`.

## Stage E tasks (detailed) — delivery (push-on-completion); close_day is already substantially on the unified substrate

### Task E1: push-on-completion (Md4)

**Files:** `src/server/agent/tools/proactive-chat.ts` (fire a push when a proactive message is actually inserted), reuse `src/server/notifications/sweep.ts` `sendPush` / the VAPID setup, tests.

**Design (§11, §16 Md4):** today web push is wired ONLY to the missed-report nag sweep; a `close_day`'s proactive message reaches a closed-app user with no nudge. Fire a **best-effort web push** when `proactive_chat_message` actually inserts a row (NOT on the B4 `onConflictDoNothing` no-op — so a recovered re-run doesn't re-push: gate the push on the insert's `RETURNING` having a row). Conditions mirror the existing push gates: the user has a push subscription, notifications aren't muted, VAPID configured. Polish title/body (e.g. a short "trener ma wiadomość" + a preview) in `messages/pl.json`. Reuse `sendPush`; swallow errors (best-effort).

- [ ] TDD: a real insert fires one push to each subscription (mock `sendPush`); a no-op conflict (re-run, same job id) fires NO push; muted/no-subscription/no-VAPID → no push. `pnpm exec tsc --noEmit`; `pnpm test` (baseline 1453). Commit: `agent: push-on-completion — nudge a closed-app user when a background turn posts its proactive message (Md4)`.

### Task E2 (light, optional): formalize close_day presentation flags / InvocationContext → role+flags

Mostly consistency, not behavior — `close_day` already runs on the runner with the heartbeat (B1), idempotent proactive by job-id (B4), and its events are persisted-but-not-surfaced. Only do this if the review of the codebase shows a concrete inconsistency worth removing; otherwise note it deferred and rely on the existing `role`-based behavior. (Retiring `/api/jobs/[id]/stream` and migrating `useJobDone`→`useTurnStream` for close_day is DEFERRED to a later cleanup — it touches the live Today close-day flow and isn't needed for the chat cutover.)

## Stage F tasks (detailed) — cleanup, error UX, e2e, and the flag flip (the finale)

### Task F1: error-terminal UX (failed turn → retry affordance + composer unlock)

**Files:** `src/ui/chat/useChatStream.ts` / `ChatPanel.tsx` (handle a `failed`/`timeout`/`error` terminal on the ON path), tests.

**Design (§5):** when a `chat_turn` ends `failed`/`timeout`/`error` (the stream's terminal frame), there is NO coach-voice assistant row (a hard failure isn't a real reply). The client must render a terminal-failed turn with a **retry affordance** (a "spróbuj ponownie" action that restores the user's message to the composer) and **unlock the composer** (the D2 poll-backstop already unlocks; ensure the failed terminal also clears `busy` immediately on the fast path). Graceful give-ups (budget, max-iterations) remain a persisted `final` coach message — unchanged.

- [ ] TDD: a `failed` terminal → no assistant reply bubble, a retry affordance shown, composer unlocked, the message restorable. Commit `chat: error-terminal UX for a failed durable turn (retry affordance + unlock)`.

### Task F2: remove the dead `message_delta` plumbing (Md2 cleanup)

**Files:** `src/server/agent/loop.ts` (stop yielding `message_delta` if nothing consumes it), `src/app/api/chat/route.ts` (the `event.type !== 'message_delta'` drop), `src/ui/chat/chatClient.ts` (the `applyEvent` `message_delta` no-op), `src/server/agent/types.ts`, tests.

**Design:** reply-at-`final` is the resolved decision; `message_delta` is now dead end-to-end. Remove its emission + the suppression handling, carefully (confirm `runAgent` doesn't rely on it internally; the photo-describer/research path via `generateAgentStream` is separate — don't touch it). Low-risk but touches the loop — keep behavior identical (the reply still lands at `final`).

- [ ] TDD: the existing loop/chat tests stay green with `message_delta` gone; commit `chore: remove dead message_delta plumbing (reply-at-final, Md2)`.

### Task F3: e2e of the cutover behaviors (flag ON)

**Files:** `e2e/*.spec.ts`, the e2e harness (`scripts/e2e.ts` — set `DURABLE_CHAT_TURNS=true` for the e2e app), tests.

**Design (§13):** with the flag ON in the e2e app, add Playwright coverage: a chat turn completes end-to-end via the durable runner (ack → runner → stream → reply rendered); a second send while one is in flight is rejected (composer locked / `409`, text preserved); the reply survives a mid-turn client drop (reconnect/resume); `close_day` still produces its proactive message. Requires Docker (Testcontainers). If Docker is unavailable here, write the specs and flag that `pnpm test:e2e` must be run in a Docker env.

- [ ] Run `pnpm test:e2e` (flag on) green; commit `test: e2e cutover behaviors (durable chat turns, flag on)`.

### Then: the flag flip + final review (decision points, surfaced to the human)
- The whole-branch final review (most-capable model) over `main` (merge-base) → HEAD.
- The **flag flip is a deploy decision** (the user's): the prod cutover sets `DURABLE_CHAT_TURNS=true` at deploy; after it proves out, a follow-up removes the flag + the in-request fallback (single path). Do NOT flip the default to ON unilaterally.

## Stage G tasks (detailed) — full hardening before the flip (final-review follow-ups)

### Task G1: real-Postgres recovery / exactly-once integration test (the F3-lesson gap)

**Files:** a new real-DB integration test (e.g. `tests/integration/durable-recovery.itest.ts`) using Testcontainers Postgres (mirror `scripts/e2e.ts`'s container setup) + run the drizzle migrations, plus a runner script (`pnpm test:integration` or fold into the e2e harness). Gate on Docker.

**Design (close the residual risk the final review named):** the recovery / attempt-guard / zombie path is currently only unit-mocked (SQL-inspected). Exercise the EXACT SQL against REAL Postgres — the same class of gap that hid F3's `targetWhere` bug. Assert behavior (not SQL strings):
1. `claimNextJob` re-claim: enqueue → claim (attempt 1, heartbeat set) → append events → make heartbeat stale → `recoverStuckJobs` resets to pending → re-claim → **prior `agent_job_events` actually DELETED**, `attempt`=2.
2. `recoverStuckJobs`: stale-`heartbeat_at` running → reset; fresh-heartbeat → NOT reset; NULL `heartbeat_at` → fall back to `started_at`. (Real `coalesce`/`make_interval`/`now()` semantics.)
3. Attempt+status guards: `markJobDone(id, staleAttempt)` → 0 rows; `markJobDone(id, currentAttempt, status=running)` → done; a SECOND `markJobDone` on an already-`done` row → no-op (status guard); `appendJobEvent(id, staleAttempt, …)` → 0 rows inserted (the conditional `WHERE EXISTS … attempt=?`).
4. `upsertAssistantTurnMessage`: insert → upsert same `turnId` → exactly 1 row, replaced (the F3 fix, against real PG).
5. `proactive_chat_message`/`onConflictDoNothing`: insert → re-insert same `source_job_id` → exactly 1 row (B4 dedup, real PG).
If ANY of these throws or misbehaves against real Postgres (an `ON CONFLICT` inference failure, a CTE not seeing its own DELETE, a guard matching zero rows wrongly), it's a real bug — FIX the product code and report it loudly (do not adjust the test to pass).

- [ ] Establish the harness, write the assertions, run green (Docker up). Commit `test: real-Postgres recovery/exactly-once integration test (closes the unit-mocked-DB gap)`.

### Task G2: pending-age watchdog (Md5)

**Files:** `src/server/db/queries.ts` (`recoverStuckPending`), `src/server/jobs/recover.ts` / `runner.ts` (call it in the sweep), tests (+ extend G1's real-DB test).

**Design (§16 Md5):** a turn stuck in `pending` (runner thread dead while the web server lives) keeps `/api/jobs/running` reporting it → composer locked forever, and the index keeps it "active" so a retry 409s. Add `recoverStuckPending(maxAgeMs)`: **fail** (`markJobFailed`-style, status→`failed`) `pending` turns older than `PENDING_MAX_MS` (generous — well beyond any legitimate wait: a chat_turn waits at most one `close_day`'s `TURN_MAX_MS` behind the exec lock; use e.g. 5 min). Failing (not re-pending) frees the index + unlocks the composer (the poll sees it gone → the failed-terminal/forceSettle UX from F1). Call it from `runnerTick`'s recovery sweep. Don't fail a freshly-enqueued pending job (the threshold guards this).

- [ ] TDD (unit + real-DB in G1): a `pending` turn older than the threshold → failed; a fresh pending turn → untouched. Commit `agent: pending-age watchdog — fail a stuck pending turn so the composer can't lock forever (Md5)`.

### Task G3: idempotency key on POST /api/chat (m7)

**Files:** `src/ui/chat/chatClient.ts` (send a client-generated `requestId`), `src/app/api/chat/route.ts` + `src/server/db/queries.ts` (ack dedupes by it), tests.

**Design (§16 m7):** a lost ack → client retry → the unique index → `409 busy`, but the turn is the user's OWN in-flight turn — a spurious "busy" on flaky mobile. The client generates a `requestId` (uuid) per send; the ack, before inserting, checks for an existing active `chat_turn` with that `requestId` for the user → if found, **return its `turnId`** (re-attach) instead of `409`. Store `requestId` in the `chat_turn` payload (query `payload->>'requestId'`); at n=1 a payload lookup is fine (no new column/index needed). A genuinely-different second message (different `requestId`) still 409s correctly (real fork). The retry must carry the SAME `requestId` (the client reuses it on retry, regenerates on a new compose).

- [ ] TDD: same-`requestId` retry → re-attach (same turnId, no 409, no duplicate job); different `requestId` while active → 409 (real fork). Commit `chat: idempotency key on POST /api/chat — a lost-ack retry re-attaches instead of 409 (m7)`.

## Per-stage exit + final verification

- After each stage: `pnpm test` green, `pnpm exec tsc --noEmit` clean, `pnpm lint` clean, and an SDD task-review per task + a stage-level review.
- Before the (eventual, single) deploy: full `pnpm test:e2e` covering the cutover behaviors (durability kill-test, reconnect/resume, no-fork reject, chat-blocked-during-close_day, recovery exactly-once, error-terminal), then the `deploy-prod` skill's gate.

## Self-Review (writing-plans checklist) — to be completed per stage as it is detailed

Stage A is detailed above; Stages B–F are roadmapped and will be expanded to task-level detail (with full TDD steps) at the start of each stage, since later-stage interfaces depend on earlier-stage decisions (e.g. the exact `runChatTurn` signature from A1/C). This staged detailing is deliberate for a core rewrite — it keeps each task's code current rather than authoring 18 tasks of code up front that drift as earlier stages land.
