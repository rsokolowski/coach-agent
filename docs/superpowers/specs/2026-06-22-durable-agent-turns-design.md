# Durable, resumable, serialized agent turns — design

Date: 2026-06-22 (revised 2026-06-23)
Update (2026-07-12): the durable runner is now the sole chat path — the legacy in-request path and the `DURABLE_CHAT_TURNS` kill switch were removed.
Status: **design — decided.** Self-reviewed against the current code (job runner, chat route,
stream route) on 2026-06-23; the open questions are now resolved decisions (see §14). A second,
subagent-verified code review on 2026-06-23 confirmed the §1–§3 claims and surfaced additional
correctness gaps and open UX decisions — consolidated in **§16** (with inline fixes folded into the
affected sections). **Implementation COMPLETE** (2026-06-27, branch `durable-agent-turns`, merged to
local `main`): the entire design is built, reviewed, and hardened — stream protocol (§9), the design-Z
lock (§16 M4: `chat_turn` index + per-user session execution advisory lock + ack `close_day` check),
exactly-once/recovery (§7: heartbeat/lease, `TURN_MAX_MS`, attempt+status-guarded writes, M1/M2 fixes),
chat-on-the-runner cutover (ack route + `runChatTurn` + LISTEN/NOTIFY), the full client wiring
(resumable tail, composer lock, reject-preserves-text, attempt-reset Md3, failed-turn retry),
push-on-completion (Md4), and the §16 follow-ups (Md5 pending watchdog, m7 idempotency key). All behind
the `DURABLE_CHAT_TURNS` kill-switch (default OFF; the in-request path is byte-for-byte unchanged).
**Verified:** 1486 host-side unit + 18 real-Postgres integration (Testcontainers) + 50 e2e (flag ON).
A real-Postgres integration suite closes the unit-mocked-DB gap that hid a critical `ON CONFLICT` bug
during the e2e. **Remaining:** only the production flag flip (a deploy-time env change, the operator's
call) and, post-flip, retiring the in-request fallback + the OFF/ON input-build duplication.

**UX-hardening pass COMPLETE** (2026-06-29, same branch, on top of the live prod deploy): a first
prod session surfaced five rough edges, now fixed. (#3) Reopen rehydrates an in-flight `chat_turn`
(the in-bubble working card + resumable tail re-attach on load — §11; previously the loader never
surfaced the in-flight turn, so it "looked lost"). (#5) The comeback/resume opener is finally
collapsed onto the unified turn (**§10 phase 6**): it is now a durable, advisory-lock-**serialized**
**background** `comeback_turn` (`source='proactive'`, delivered via the proactive poller) that
**queues behind** the active turn — so it can no longer run concurrently in-request and re-answer a
just-answered question (the observed prod bug). (#1/#4) The bottom strip is now the
**background-activity indicator** (close_day + comeback_turn) with neutral per-job labels; the live
chat turn shows ONLY in-bubble (de-dup). (#2) A "W kolejce" queue lists pending background jobs. This
resolves the **§16 Md6** open question toward **queue-behind for background turns** (reject only
chat-vs-chat; chat-vs-close_day keeps the existing reject). **No DB migration** — `comeback_turn` is a
new `agent_jobs.type` string value; fork-prevention is an ack guard (`findActiveComebackJob`), not an
index. Delivery reliability: the client pokes the running-jobs poll the instant the reconcile ack
commits the (pending) job, so the working→idle delivery edge can't miss a fast opener inside the 20 s
idle-poll backoff (a `/code-review` finding). Still behind `DURABLE_CHAT_TURNS`; the reconcile route +
client both branch on it (OFF = historical in-request opener byte-for-byte). **Verified:** 1843
host-side unit + 25 real-Postgres integration (incl. a deterministic comeback serialization /
ordering / idempotency suite) + 56 e2e (flag ON). **DEPLOYED to prod 2026-06-29** (main / origin /
prod host at `cd70cff`; verified `/api/health` ok + live commit). Plan:
`docs/superpowers/plans/2026-06-27-durable-turns-ux-hardening.md`.
Author: project author (with Claude collaboration)

> This is a foundational, app-wide change to how every agent turn runs. It emerged while
> designing the user-video feature (`2026-06-21-user-video-upload-design.md`): a clip turn
> can take 15–40 s, which exposed a gap that already exists for *all* turns today. The video
> spec depends on this backbone for robustness but does not require any clip-specific async
> machinery once this lands. Treat this as its own work item.

## 1. Motivation

Today an interactive chat turn runs **inside the HTTP request** (`POST /api/chat` drives the
agent loop and streams events over SSE on the same response). Two things follow from that, and
it's worth being precise about which is actually broken:

- **What already works.** `streamAgentSse` (`src/server/agent/sse.ts`) flips a `clientGone` flag
  on a dropped client and **runs the loop to completion anyway**, "so the paid-for assistant
  reply is still persisted." On the single-VM prod host the request handler is a long-lived Node
  function, so a backgrounded tab or a network blip does **not** lose the reply — it lands in
  `chat_messages` and shows on reload. So the work is already decoupled from the *client
  connection*.
- **What's actually broken.** The work is still tied to the **HTTP request lifetime** and there
  is **no live-view resume**:
  1. **No resumable live view.** When the connection drops mid-turn the user sees the stream
     die; reopening shows nothing until the turn finishes and the final row appears. There is no
     way to re-attach to an in-flight turn and watch it continue.
  2. **No survival across a server restart.** A turn running when the process restarts
     (deploy — and there are live users, so deploys happen) is interrupted with no clean
     recovery: partial tool side effects are stranded and the user must resend.
  3. **No serialization / no-fork guarantee.** The chat path takes **no per-user lock**
     (`src/app/api/chat/route.ts`). Two concurrent `POST /api/chat` for the same user both run
     the loop, both spend LLM budget, and both mutate shared state — e.g. two onboarding turns
     both calling `create_goal`. This is a latent correctness bug *today*, independent of
     durability.

These get worse as turns get longer (a video-analysis turn is 15–40 s — exactly the window a
phone is most likely to background, and long enough to straddle a deploy).

Two transports were considered and rejected as the fix:
- **SSE alone** is not a durable transport — the stream dies when the connection dies.
- **WebSockets** do **not** help: a WS dies on background/close exactly like SSE, and neither
  survives the app closing. (WS would also add a persistent-connection layer over the
  Cloudflare tunnel for zero functional gain — against CLAUDE.md rule #8.)

The transport was never the limiting factor. **The fix is to decouple the work from the request:
make the turn a durable, server-side unit; make the stream a resumable *tail* of a durable event
log; and serialize turns per user so the conversation can never fork.** The job runner already
gives us the durable-execution half for `close_day`; this design generalizes it to every turn and
adds the two pieces it lacks — a real resume protocol and a real per-user lock.

## 2. The model (one durable backbone for every turn)

Every agent turn — interactive chat, the video-analysis turn, `close_day`, the comeback
opener — becomes the **same** durable, serialized unit of work:

1. **Ack = durable commit, behind two gates.** The request that starts a turn first checks the
   **ack gates** (§5): (a) is this user already over the daily LLM budget? and (b) does this
   user already have an in-flight turn? If either gate trips, the request is **rejected
   synchronously** and nothing is committed (the composer keeps the user's text — §6). Otherwise
   it persists the user message **and** commits a turn record in **one transaction**, then
   returns immediately with a turn id. *After the ack, the turn is guaranteed to run to
   completion exactly once, regardless of the client connection or a server restart.* Nothing is
   lost post-ack.
2. **Server-side processing, detached from the request.** The agent loop (`runAgent`,
   `src/server/agent/loop.ts`) runs on the job runner (or an equivalent worker), **never inside
   the request**, writing every `AgentEvent` (`message_delta | tool_use | tool_result | final |
   error`) to a durable, monotonically-id'd event log. A turn that is interrupted (process
   restart, stuck tool) is recovered and re-run **exactly once** — durability and exactly-once
   are designed together (§7), not assumed.
3. **Resumable SSE tail.** The client opens an SSE stream for the turn id that **replays
   persisted events from a client-supplied cursor, then tails live** until the turn is terminal.
   A reconnect (foreground after background, network blip, app reopen) resumes seamlessly,
   de-duplicating by event id. This is today's `GET /api/jobs/[id]/stream` pattern, but the
   resume protocol it lacks is built here (§9), not assumed to exist.
4. **Per-user serialization → no fork.** At most one in-flight turn per user, enforced
   **authoritatively in the database** (a partial unique index, §6), not merely by an advisory
   lock or by the runner happening to be single-process. The composer is **locked client-side**
   while the user has an in-flight turn; a second send is rejected at ack (gate b) with the
   user's text preserved. On reopen, lock state derives from server turn state, not local memory.
5. **`close_day` and all background turns unify into this.** They are the same durable, serialized
   turns; they differ only in **presentation** (nobody live-tails by default; intermediate
   tool-use isn't surfaced — only the final, delivered via the proactive poller + push). Crucially
   the **execution role** (`'chat' | 'close_day'`) is *kept* — it drives tool availability and the
   reply protocol (§10) — and is **orthogonal** to the presentation flags. The role does not
   "collapse into" presentation.
6. **Delivery when disconnected.** Because work + events are durable: app reopened → replay the
   turn's events / load the final `chat_messages` row; app closed → web push (VAPID, `enablePush`,
   already shipped) nudges. No held connection is required for correctness — the connection is
   only an optimization for live viewing.

## 3. What already exists vs. what is net-new (honest accounting)

The durable-*execution* half is in production for `close_day`. The **resume protocol** and the
**no-fork lock** are **not** — the review found both claimed-as-done in the original draft when
they are net-new. Naming them honestly is what makes the rollout estimable.

**Reuse as-is (verified present):**
- **`agent_jobs`** (`id, userId, goalId, type, payload, status, createdAt, startedAt,
  completedAt, error`) + **`agent_job_events`** (`id bigserial, jobId, ts, type, payload`; index
  `(jobId, id)`).
- **Runner** (`src/server/jobs/runner.ts`): `claimNextJob`, `processOneJob`, `startRunner` (poll
  loop, `JOB_RUNNER_POLL_MS` default 2000, drains ≤5 jobs/tick, overlap-guarded), started in-process
  from `src/instrumentation.ts`. Prod runs a single `node server.js` (Next standalone) — one runner.
- **Durable event log + a stream route** (`src/app/api/jobs/[id]/stream/route.ts`):
  ownership check → replay `listJobEvents(jobId, sinceId)` → poll for new events + status until
  terminal (`POLL_MS` 1000, `STREAM_TIMEOUT_MS` 5 min) with `hello/end/timeout/error` frames +
  15 s heartbeats. The *log* is durable and the query already takes a cursor.
- **Disconnected delivery**: proactive poller (`/api/chat/proactive`), `useRunningJobs`
  (`/api/jobs/running`), web push.

**Net-new (the review corrected the draft here — do not budget these as "extraction"):**
- **A real resume protocol (§9).** Today the stream route **ignores `Last-Event-ID`, never emits
  an SSE `id:` line, and always replays from `0`**; the only client consumer (`useJobDone`,
  `fetch`-based) **does not reconnect, has no visibility handler, ignores event ids, and treats a
  clean EOF as terminal.** Resume must be built: cursor in / `id:` out / client reconnect-with-cursor
  on visibility & reopen / dedupe-by-id / an actual streaming-transcript renderer (today's client
  renders no transcript — it only watches the terminal edge).
- **A real per-user no-fork lock (§6).** `claimNextJob`'s `pg_try_advisory_xact_lock(hashtext(user_id))`
  is **transaction-scoped — released at claim-commit**, so it serializes two *simultaneous claims*
  but does **not** stop claiming turn B while turn A (same user) is already `running`. Today's
  apparent serialization is an accident of the single-process sequential runner, not an invariant.
  The interactive chat path has **no per-user lock at all**. The invariant must be enforced
  explicitly.
- **Exactly-once under recovery (§7).** `recoverStuckJobs` resets `running` jobs older than 5 min
  with **no heartbeat/lease**, runs **only at boot**, never clears the re-claimed job's old events,
  and `runAgent` has **no mid-turn checkpoint** (re-runs from iteration 0, re-executing every tool
  call). Turning every chat turn into a recoverable job makes this load-bearing; it needs a real
  mechanism, designed below.
- **Ack-time gates (§5)** — synchronous budget + serialization checks that don't exist today
  (budget is checked *inside* the loop and surfaced as a coach message; there is no ack gate).
- **A turn execution timeout (§7)** — nothing currently bounds a turn's wall-clock except the
  *viewing* stream's `STREAM_TIMEOUT_MS`, which does not stop execution.

## 4. Data model

Reuse `agent_jobs` + `agent_job_events` as the turn substrate. Additions:

- **`agent_jobs.type` gains `'chat_turn'`** alongside `'close_day'` / `'exercise_research'` /
  `'manual'`. The `payload` carries the user message, `goalId`, attachments (`photoIds`, `clipId` —
  `clipId` is forward-referenced from the video spec and not present in code yet), form answers, the
  execution `role` (`'chat' | 'close_day'`, §10), and the presentation flags (`liveTailed`,
  `surfaceSteps`). (`agent_jobs.type` is a plain `text` column with no DB-level CHECK — adding
  `'chat_turn'` is a TS-union + runner-dispatch change, no value migration. A turn **is** an
  `agent_jobs` row: `turn_id === agent_jobs.id` (uuid); "turnId" and "jobId" name the same value.)
- **`agent_jobs.heartbeat_at timestamptz`** — bumped by `processOneJob` every ~15 s while a turn
  runs (§7). Recovery keys off this, not `started_at`.
- **`agent_jobs.attempt int NOT NULL DEFAULT 0`** — incremented on every (re-)claim. Lets us
  supersede a prior attempt's events and tag cost rows per attempt.
- **Partial unique index** `agent_jobs_one_active_per_user`
  `ON agent_jobs(user_id) WHERE status IN ('pending','running') AND type = 'chat_turn'` — **fork
  prevention only**: at most one active *chat* turn per user; a second chat `INSERT` fails → ack
  rejects (`409 busy`). It does **not** cover `close_day` (design **Z**, §6/§16 M4): the
  no-concurrent-*execution* guarantee is a per-user **session-scoped execution advisory lock** the
  runner holds for each `chat_turn`/`close_day`'s duration, and the chat-vs-`close_day` block is an
  **ack-level check**. The index creates trivially clean (no `chat_turn` rows exist yet — no
  data-compliance step needed); it is behavior-bearing, so it ships with the ack-gate phase, not the
  additive columns above.
- **`chat_messages.turn_id uuid NULL`** referencing the turn — on the **user** row (written at
  ack) and the **assistant** row (written on terminal). The assistant row is keyed by `turn_id`
  (unique) so a recovery re-run **upserts** rather than duplicating the reply, and a reconnect can
  reconcile "is the final message already in history?" without double-rendering.
- **`llm_calls.turn_id` + `llm_calls.attempt`** — so a recovery re-run's cost is attributable and
  **superseded attempts are excluded from the budget sum** (§7), avoiding double-charging the cap.

Boundary unchanged: `agent_job_events` is the **live transcript** (source of truth *during*
streaming); `chat_messages` is the **durable history** (final assistant message + `metadata` —
`form/citations/videos/cta` — written on the terminal event; note `photos` rides on the **user**
row, not the assistant terminal row). Events for a **terminal** turn may be pruned after a retention
window (§7); events for a non-terminal turn are never pruned.

## 5. Turn lifecycle (interactive chat)

```
POST /api/chat { message, photoIds?, clipId?, formAnswers? }
  ├─ ack gate (a): isTrainerOverBudget(user)?  → 200 { rejected:'budget', message: TRAINER_BUDGET_MESSAGE }   (nothing committed)
  ├─ ack gate (b): user has an active turn?     → 409 { rejected:'busy' }                                      (nothing committed; composer keeps text)
  └─ tx: insert user chat_messages row (turn_id) + insert agent_jobs row (type='chat_turn', status='pending')
        │  the partial unique index makes gate (b) race-proof: a concurrent second INSERT fails here
  └─ signal the runner to claim immediately (in-process trigger / LISTEN-NOTIFY, §8)
  └─ 200 { turnId }                                  ← ACK. Work is now guaranteed, exactly once.

GET /api/turns/{turnId}/stream            (generalized from /api/jobs/[id]/stream, with real resume)
  └─ ownership check
  └─ resume cursor: Last-Event-ID header (or ?sinceId=) → replay listJobEvents(turnId, cursor)
  └─ each frame carries SSE `id: <eventId>`; tail live (message_delta / tool_use / tool_result)
  └─ terminal:
        done   → emit the assistant message id; client reconciles with history (no double-render)
        failed → emit error; client shows a retry affordance; composer unlocks

runner: claim (sets status='running', attempt++, heartbeat_at=now, clears prior-attempt events)
        → runAgent(...) under a TURN_MAX_MS watchdog, heartbeating every ~15 s
        → append each event durably
        → on terminal: upsert assistant chat_messages row (by turn_id, + metadata + post-run cta)
                        → markJobDone   (status='done')   ── frees the unique index → composer unlocks
        → on throw / timeout: append 'error' event → markJobFailed (status='failed') ── also frees the index
```

- **Happy path** matches today's persistence shape (user row eager, assistant row once on `final`),
  but the assistant row and the post-run `cta` computation move from the request into the runner's
  terminal handling, keyed by `turn_id`.
- **Error-terminal path is defined, and the contract *changes*.** Today's behavior is more nuanced
  than the original draft said: an `error` *event* yielded by the loop is converted to a **persisted**
  `CHAT_ERROR_FALLBACK_MESSAGE` coach row (`route.ts:266-272`); only a hard *throw* that bubbles past
  the loop persists nothing (caught in `sse.ts`, shows `[błąd: …]`). Under the runner a throw/timeout
  → an `error` event in the durable log + `markJobFailed`, and we **deliberately stop writing** a
  coach-voice `chat_messages` row for a hard failure (it isn't a real reply — this *changes* the
  current fallback behavior); the client renders a terminal-failed turn with a retry affordance, and
  **the composer unlocks on `failed` as well as `done`.** (Graceful give-ups — budget,
  repeated-failure, max-iterations — remain `final` events with a persisted Polish coach message,
  exactly as today.)
- **Reconnect** at any point: re-open the stream with the cursor; missed events replay (deduped by
  id), then live tail resumes. Background→foreground and app-reopen are the same path.
- **Composer** is disabled from send until the turn is terminal (driven by a running-turn signal,
  §6).

## 6. Serialization & the no-fork guarantee

The user requirement: **while a turn is processing, the user cannot start a concurrent (forking)
turn.** Enforced in depth, surviving reconnects and restarts:

1. **The lock — three mechanisms (design Z).** "At most one *chat* turn per user, and no two coach
   agent-flows *executing* at once," enforced by three complementary pieces:
   - **`chat_turn`-only unique index** `agent_jobs(user_id) WHERE status IN ('pending','running') AND
     type = 'chat_turn'` → **fork prevention**. The ack inserts the chat-turn row in the user-message
     transaction; a second chat's insert **fails on the constraint** → `409 busy`. Holds regardless of
     web-worker count.
   - **Per-user session-scoped execution advisory lock** → **no concurrent execution**. The runner
     acquires `pg_advisory_lock(hashtext(user_id))` (session-scoped, on the job's execution connection)
     before running a `chat_turn` or `close_day`, releasing it on terminal. This DB-guarantees **at most
     one such agent flow per user executes at a time** — multi-worker-safe, *not* the single-process
     accident. It **auto-releases when a worker's connection drops**, so a crashed turn's lock frees and
     recovery (§7) can re-claim. `exercise_research` does **not** take the lock (exempt, runs
     concurrently — §14). (This supersedes the old transaction-scoped `pg_try_advisory_xact_lock`, which
     released at *claim* and so couldn't span execution — the spec's original complaint about advisory
     locks.)
   - **Ack-level `close_day` check** → **no chat composed during `close_day`**. A chat ack is rejected
     (`409 busy`) if the user has an active `close_day`. The execution lock makes *execution* mutually
     exclusive; this ack-check makes *composing* mutually exclusive (the stale-intent guarantee, §10/§14).
2. **The durable queue.** `agent_jobs` is the durable FIFO substrate. A second **chat** turn is
   **rejected** (the index + `409 busy`), never queued — a message composed before seeing the reply is
   a *fork in intent*. **`close_day` jobs, by contrast, may sit pending and drain one-at-a-time** via
   the execution lock (multiple backlogged day-closes are fine; **no chaining mechanism needed**). A
   chat send while a `close_day` is active is rejected at ack (the `close_day` check above), not queued
   — a queued message would later run against plan mutations the user never saw (§14).
3. **Client composer lock.** Generalize `useRunningJobs` → "does this user have an in-flight turn?"
   (it must include `'chat_turn'` in the running-types filter — today `/api/jobs/running` filters to
   `['close_day']`). The composer disables until the turn is terminal. On reopen, this derives from
   server state (a running turn → locked + resumable spinner; none → unlocked). The DB invariant +
   `409 busy` is the backstop for the ~5 s poll window and for multi-tab/multi-device races.
4. **Reject UX.** A `409 busy` (or `budget`) reject **must return the user's typed text to the
   composer** — "nothing lost after ack" does not cover a *pre-ack* reject, so the client must not
   clear the input until it has a `turnId`.
5. **Scope.** The **fork** guarantee (one active *chat* per user) is the `chat_turn`-only index. The
   **execution** guarantee (no two coach agent-flows running at once per user) is the session execution
   lock, covering `chat_turn` + `close_day`; `exercise_research` is **exempt** (runs concurrently — §14,
   §16 M4). `close_day` enqueue is **unchanged** (multiple may sit pending and drain via the lock — Z
   deliberately avoids the one-active-per-user enqueue change and the data-compliance migration that
   scope-X would have forced). Goal-scoping of *delivery* (proactive poller uses `getSelectedGoal`) is
   unchanged.

## 7. Durability: exactly-once, heartbeat, recovery, turn timeout

Making every turn recoverable is what makes it "genuinely durable" — but recovery without
exactly-once would double-run side effects. These are designed together.

- **Heartbeat / lease (not a flat age).** `processOneJob` bumps `agent_jobs.heartbeat_at` every
  ~15 s while `runAgent` is iterating. Recovery resets a `running` turn to `pending` only when its
  **heartbeat is stale** (e.g. `> RECOVERY_STALE_MS`, default 90 s = ~6 missed beats), not on the
  original `started_at`. A legitimately long turn (a 15–40 s video turn, a multi-step close_day)
  keeps its lease and is never reset; only a turn whose worker actually died is recovered.
  **The heartbeat must be a separate wall-clock liveness timer, decoupled from loop progress (§16
  Md7)** — if it is bumped only "while iterating," a single long tool call looks dead and the
  per-type `TURN_MAX_MS` ends up coupled to the global `RECOVERY_STALE_MS`. A timer-driven heartbeat
  lets `RECOVERY_STALE_MS` stay small regardless of how long any one turn type runs.
- **Periodic recovery (not boot-only).** Run `runRecoverySweep` on the runner's poll loop (every N
  ticks), not just from `instrumentation.ts` at boot. Without this, a turn whose worker died in a
  never-restarting process would leave the composer locked indefinitely (§6 derives the lock from
  the live `running` row). **The sweep must also bound turns stuck in `pending` (§16 Md5)** — a turn
  that is never *claimed* (runner thread dead while the web server lives, or a wedged overlap guard)
  is not covered by the stale-`running` reset or by `TURN_MAX_MS`, and would lock the composer
  forever; add a pending-age alarm.
- **Turn execution timeout.** A `TURN_MAX_MS` watchdog (configurable; e.g. 120 s for chat, higher
  for video) aborts `runAgent` and marks the turn `failed` if it neither completes nor heartbeats
  within budget. This bounds the worst case and, with §6, guarantees the composer always unlocks.
  `TURN_MAX_MS` must be **< `RECOVERY_STALE_MS` of a healthy worker's reach** so a live-but-slow
  turn is timed-out cleanly by its own worker rather than racing the recovery sweep.
- **Clean replay on re-claim.** On (re-)claim the runner increments `attempt` and **deletes the
  turn's prior `agent_job_events`** (a re-claim only happens when the turn did not reach terminal,
  so the partial transcript is safe to discard). This restores the §11 guarantee — replay returns
  exactly one clean transcript, no interleaved double-run.
- **Idempotent side effects (exactly-once at the seams).** A re-run restarts `runAgent` from
  scratch and re-executes tool calls, so each mutation tool must be idempotent under re-run. **The
  per-tool audit below must be exhaustive over *every* INSERT-style mutation, not just the examples —
  the review (§16 M1) found a broken case this list originally missed.**
  - **Already safe** (natural-key upserts): `write_day_summary` (`onConflictDoUpdate` on
    `(goalId,date)`; note the chat-context guard *refuses* to overwrite an existing summary, so a
    chat re-run throws rather than silently upserts), `add_plan_item` (upsert on
    `(goalId,plannedDate)` with `setWhere status != 'done'`, won't clobber a `done` session — but a
    replay onto a `skipped` row flips it back to `planned` while leaving a stale `actual`: a minor
    state inconsistency, §16 m8).
  - **NOT safe — must be fixed (§16 M1):** `proactive_chat_message` is a bare `INSERT` with no dedup
    key, and it is `close_day`'s primary user-visible output. A recovered/re-run turn **duplicates the
    proactive message** and corrupts the `install_pwa` CTA (it reads `countProactiveForUser` before
    insert). Make it idempotent under re-run (dedupe by `turn_id`, or emit it only from the terminal
    handler keyed by `turn_id`). Same scrutiny applies to KB-note creation and any append-style
    workbook write.
  - **Made safe here:** the assistant `chat_messages` row is upserted by **`turn_id`** (unique) →
    a re-run replaces, never duplicates, the reply. `llm_calls` rows are tagged with
    `(turn_id, attempt)` and the **budget sum excludes superseded attempts** so a re-run does not
    double-charge the daily cap. `exercise_research` dedupes on its existing natural key — **slug
    only** (the `exercise_videos` library is global cross-user/cross-goal; there is no goal in the
    key, §16 m1), not slug+goal.
  - **Accepted as harmless:** `agent_audit` rows may duplicate across attempts (append-only audit;
    not used for control flow). Note it explicitly rather than pretend it's exactly-once.
- **Attempt-guarded terminal transitions (§16 M2).** Today `markJobDone`/`markJobFailed` update by
  `id` only (no status/attempt guard), so an old attempt's worker can clobber a newer attempt after a
  re-pend+re-claim. Terminal transitions **and** event appends must be attempt-guarded
  (`… WHERE id=? AND attempt=?`); a write from a superseded attempt is a no-op. (Also unify the clock:
  terminal writes currently use app-clock `new Date()` while `claimNextJob` uses DB `now()`.)
- **Retention.** Prune `agent_job_events` only for **terminal** turns, after a retention window that
  comfortably exceeds a plausible disconnect (the §9 client falls back to `chat_messages` history
  once events are gone, so the window bounds only *live-replay*, not correctness).

## 8. Latency

Routing chat through the 2 s-poll runner naively would add up to ~2 s of first-token latency —
unacceptable for chat. **Decision: signal the runner on enqueue** (the original draft's option (a)):
since the runner and web server share one process today, an in-process trigger claims a
freshly-committed turn in milliseconds (with Postgres `LISTEN/NOTIFY` as the cross-process upgrade
path if the runner is ever split out). One execution path; no in-request fallback.

The in-request-with-durable-tee alternative (old option (b)) is **rejected**: it runs the loop
outside the claim/`status`/lock protocol, so it reintroduces exactly the concurrent-same-user-turn
race this design exists to close (§3, §6), and forces two code paths plus a double-run guard. The
small latency edge isn't worth reopening the fork hole.

One honest cost the original draft missed: moving from a *single streaming POST* (today) to
*ack + separate `GET /stream`* adds **one client round-trip** before first token, independent of
how fast the runner claims (~100–300 ms on mobile/Cloudflare). Acceptable, and mitigable later by
streaming the first events on the ack response itself (a hybrid we can add without changing the
durability contract). Lowering the poll interval is **not** the mechanism — signaling is.

A **second** latency cost the review surfaced (§16 Md1): signaling fixes *claim* latency, but the
stream itself tails the durable log on a **1 s poll** (`stream/route.ts` `POLL_MS=1000`). Today's
in-request stream delivers tool-activity in real time (in-process generator → SSE); routing it
through a 1 s-polled event log makes each chip/token land up to 1 s late, *on top of* the round-trip
above. The signal-on-enqueue decision does not address per-event delivery — close that with
`LISTEN/NOTIFY`-driven pushes to the open stream (or a sub-second active-tail poll) so the live view
isn't a regression from today's real-time feel.

## 9. Resumable stream protocol (net-new)

Generalize `/api/jobs/[id]/stream` into `/api/turns/{id}/stream` **and build the resume protocol it
currently lacks**:

- **Server:** read the resume cursor from the `Last-Event-ID` request header (fall back to a
  `?sinceId=` query param); `replay listJobEvents(turnId, cursor)`; **emit every frame with an SSE
  `id: <eventId>` line** (not just an `id` field inside the JSON). Keep `hello/end/timeout/error`
  frames + 15 s heartbeats + the terminal-on-connect short-circuit (replay + `end` + close).
- **Client:** the `fetch`-based reader tracks the highest event id it has applied, **reconnects
  with that cursor** on (a) stream EOF while the turn is non-terminal, (b) `visibilitychange →
  visible`, and (c) app reopen, and **dedupes by id** (applying an already-seen event is a no-op).
  Build the **streaming-transcript renderer** in `ChatPanel` (message_delta / tool_use /
  tool_result live), and on the terminal frame **reconcile against history by `turn_id`** so the
  final message isn't rendered twice (live bubble vs. the persisted `chat_messages` row).
  - **Decide first whether to surface `message_delta` at all (§16 Md2).** Today chat *suppresses*
    delta text end-to-end (server drops it at `route.ts:259`, client no-ops it at
    `chatClient.ts:70`); the reply lands in one shot at `final`, and only tool chips stream. Rendering
    deltas live is **net-new UX** and forces per-token rows into the durable log (write
    amplification, makes §7 retention load-bearing). Either commit to streaming+persisting deltas, or
    keep reply-at-`final` and let the "live transcript" stay tool-chips-only — don't leave it implicit.
  - **Dedupe-by-id is not enough across a re-claim (§16 Md3).** On recovery the runner clears prior
    events and re-runs, emitting **new-id** events; a client that already rendered attempt-1 keeps it
    (the ids never repeat) and stacks attempt-2 on top — a visible glitch, with a mid-turn **deploy**
    as the common trigger. The frames must carry `attempt`; on an attempt bump the client **resets**
    its live-transcript state before applying the new attempt's events.
- **Ownership** check unchanged (load the turn, compare `userId`, 404 on miss/not-owned).

This is the riskiest *new* surface in the project (it replaces the in-request stream that has
worked reliably), which is why it lands behind the rollout flag (§12) with the in-request path as
fallback until proven.

## 10. Unifying `close_day` and background turns

Once chat turns are durable, serialized jobs, background turns differ along **two orthogonal axes** —
the review's correction to the original "it all collapses to presentation" framing:

- **Execution role (`'chat' | 'close_day'`) — kept, load-bearing.** It is *not* cosmetic: it gates
  whether `send_user_message` is even offered, the entire **terminal-reply protocol** (chat replies
  via `send_user_message → final`; background turns use the trailing-text result), the silent-turn
  nudge, give-up copy, cost attribution, the `[UNCLOSED_DAYS]` preamble, and three tool guards
  (`day-summary` date rules, `proactive-chat` refusal-from-chat, `update-past-session` today-rule).
  Chat-on-the-runner must keep passing `role: 'chat'`; we do not flatten it into a generic job.
- **Presentation flags — new, orthogonal.** `liveTailed` (is anyone watching? → background turns
  default off; delivery is proactive poller + push) and `surfaceSteps` (render intermediate
  `tool_use`/`message_delta`? → off for background turns; events are still persisted for
  debugging/replay, just not shown). The `close_day` day-summary card is a presentation concern of
  the `close_day` role's terminal output.

So `proactive_chat_message`, the `close_day` backstop, and the current `InvocationContext`
special-cases become **role behavior + presentation policy on a turn**, expressed as the role enum
(unchanged) plus the two flags — not a separate execution path. Migrating `close_day` onto the
unified turn record is the last phase: it already uses the runner, so it is mostly adding `turn_id`,
the heartbeat, and the presentation flags.

**Serialization consequence (intended, must be surfaced in UX).** Unifying onto one
one-active-turn-per-user invariant means a running `close_day` now **serializes against the user's
next chat turn** (today they run on different mechanisms and can race — a latent bug this fixes).
The cost is that a chat send can briefly wait behind a background job. Mitigate by **prioritizing
chat** (the runner claims `chat_turn` ahead of background types for the same user) and/or surfacing
a "trener kończy podsumowanie dnia…" hint when gate (b) defers a send to a background turn.

**Open question the review raised (§16 Md6):** chat-priority claiming only reorders *pending* jobs —
once a `close_day` is `running` it holds the slot, so the user's chat send is **rejected at ack**,
not merely delayed. And §6.2's "fork in intent" rationale for *rejecting* a second turn does **not**
apply here: a message typed while a *background* job runs forks no reply the user has seen.
Reconsider **queue-or-preempt for chat-vs-background** (reject only chat-vs-chat), and note that
shipping gate (b) before this is settled lands the degraded UX early (§16 Md6, and the phasing note
in §12).

## 11. Delivery when disconnected (existing pieces, now applied to all turns)

- **Reopen while turn still running** → stream resumes via the cursor (§9); spinner + locked
  composer until terminal.
- **Reopen after turn finished** → the assistant message is already in `chat_messages` (keyed by
  `turn_id`); the proactive poller / history load shows it. Nothing to replay.
- **App closed** → web push notifies; on open, as above.

No new transport. SSE + durable log + poller + push covers every case; this is the existing
`close_day` delivery story, now applied to all turns.

## 12. Migration / rollout (phased; behind a flag)

> **Build model update (2026-06-23):** the author decided on **no piecemeal deploys** — the whole
> effort ships in **one** deploy at the end. So the phases below are a **build order**, not deploy
> increments, and the per-phase "ships before X / inert until phase 4 / interim lock" caveats are
> **moot** (we never run a half-built state in prod). The executable breakdown lives in
> `docs/superpowers/plans/2026-06-23-durable-turns-end-state.md` (stages A–F). A single **cutover
> kill-switch flag** is kept only to de-risk the one end-deploy, then removed.

1. **Stream protocol + resume (net-new, §9).** Build `/api/turns/{id}/stream` with cursor-in /
   `id:`-out, the client reconnect-with-cursor + dedupe + transcript renderer. Prove it against the
   existing `close_day` job's events first (a turn type already on the runner) — no chat behavior
   change yet. *(This is real work, not the "extraction" the draft implied.)*
2. **Schema + ack gates + lock (§4, §5, §6).** Add `chat_turn`, `heartbeat_at`, `attempt`, the
   partial unique index, `chat_messages.turn_id`, `llm_calls.turn_id/attempt`. Add the synchronous
   budget + serialization ack gates and the `409 busy` / budget-reject responses (composer keeps
   text). No execution change yet — gates can ship before chat routes through the runner. **Two
   caveats from the review:** (i) the budget gate (a) works immediately, but the **no-fork gate (b)
   is inert for chat until phase 4** — the unique index only constrains `agent_jobs` rows, and chat
   creates none until execution moves to the runner, so the latent concurrent-chat fork bug (§1.3)
   survives phases 2–3 (§16 M3). If closing that bug now matters, add an interim lightweight lock
   (advisory lock or a `user_state` flag) to the in-request path. (ii) Shipping gate (b) here also
   activates the "`close_day` blocks chat" UX (§10) **four phases before** its mitigation in phase 6
   — either flag-gate it or settle the queue-vs-reject question first (§16 Md6). (iii) The **additive
   nullable/`attempt` columns** already shipped (done). The **lock is design Z** (§6.1, §16 M4): a
   `chat_turn`-only unique index (creates trivially clean — **no data-compliance step**) + a per-user
   **session-scoped execution advisory lock** in the runner + an **ack-level `close_day` check**. There
   is **no `close_day` enqueue change** (scope-X's chaining + migration are avoided). Caveats (i)/(ii)
   above are **moot** under the no-piecemeal-deploy build (see the §12 header note): the fork bug is
   closed by the real architecture, not an interim lock, because we never ship midway.
3. **Exactly-once + recovery hardening (§7).** Heartbeat, periodic recovery, `TURN_MAX_MS`
   watchdog, clear-events-on-re-claim, `turn_id`-keyed assistant upsert, superseded-attempt cost
   exclusion. Land before routing chat through the runner — it's the safety net that makes routing
   safe.
4. **Route chat turns through the runner (riskiest — the core loop).** Ack = persist user message +
   commit turn; runner (with §8 signaling) runs `runAgent` with `role:'chat'`; client tails the
   resumable stream. Behind a flag with the current in-request path as fallback until proven.
5. **Composer lock + reconnect/replay UI (§6, §9).** Generalize `useRunningJobs` (add `chat_turn`);
   resume on visibility/reopen; reconcile the terminal message against history (no double-render).
6. **Collapse `close_day` (and the comeback opener) onto the unified turn (§10).** Add `turn_id` +
   presentation flags; keep the `role` enum; retire the ad-hoc `InvocationContext` plumbing in favor
   of role + presentation flags. Add chat-priority claiming.

Each phase is independently shippable and testable; the app keeps working throughout. Phase 1 and
the **additive columns** of phase 2 are pure additions; phase 2's **lock** (the `type`-scoped unique
index, §16 M4) and phase 3 carry behavior changes; the user-facing switch is the flag in phase 4.

## 13. Testing

- **Durability:** kill the client mid-turn → the turn still completes server-side; tool side effects
  land **once**; reconnect replays the full transcript; final message in `chat_messages`.
- **Restart durability:** restart the process mid-turn → the turn is recovered and completes
  exactly once; partial side effects are not duplicated (natural-key + `turn_id` upserts); the
  re-claim cleared the prior attempt's events so replay is clean.
- **Resume:** reconnect with a cursor returns exactly the missed events, no gaps/dupes; live tail
  continues; reconnect on `visibilitychange` and on app-reopen both work; an already-seen event
  applied twice is a no-op.
- **No-fork / serialization:** a second send while a turn is in flight is blocked client-side
  (composer locked) **and** rejected at ack (`409 busy`) — verify the DB unique index makes
  concurrent acks race-proof (only one row in `(pending,running)` per user); the rejected text is
  preserved in the composer; never two concurrent turns for one user.
- **Budget at ack:** an over-budget user is rejected synchronously at ack with the Polish message;
  no turn is committed; a recovery re-run does not double-charge the daily cap (superseded attempts
  excluded).
- **Turn timeout / recovery:** a hung tool → `TURN_MAX_MS` fails the turn, composer unlocks; a
  dead-worker turn is recovered by the periodic sweep (stale heartbeat), not stranded; a
  legitimately long turn keeps its lease and is never reset.
- **Error path:** a hard throw → terminal `failed`, error event in the log, no coach-voice assistant
  row, retry affordance shown, composer unlocked.
- **Background turns:** `close_day` still produces its proactive message + day-summary; intermediate
  tool-use is not surfaced (presentation flags); the `role` still gates the reply protocol/tools.
- **Push:** closed-app turn completion fires a push; opening lands on the final message.
- Host-side, mocked LLM/DB per project rules.

## 14. Resolved decisions (were open questions)

- **Execution location / latency:** signal-the-runner (§8). In-request-with-tee **rejected** — it
  reopens the concurrency race.
- **Second turn while one is in flight:** **reject** (`409 busy`), not queue (§6) — a pre-reply
  message is a fork in intent; the locked composer makes reject the natural UX. Text is preserved.
- **No-fork enforcement:** **partial unique index** `agent_jobs(user_id) WHERE status IN
  ('pending','running') AND type IN ('chat_turn','close_day')` (§6) — scoped to the serialized types
  (§16 M4), not the transaction-scoped advisory lock (which can't span processing) and not the
  single-process accident.
- **Exactly-once under recovery:** heartbeat/lease + periodic sweep + `TURN_MAX_MS` watchdog +
  clear-events-on-re-claim + `turn_id`-keyed assistant upsert + superseded-attempt cost exclusion
  (§7).
- **Budget:** checked **synchronously at ack** (§5), in addition to the existing in-loop check.
- **Turn ↔ message linkage:** `chat_messages.turn_id` (unique on the assistant row) — chosen over
  "id-in-terminal-event" because it also gives idempotent re-run upsert and history reconciliation
  (§4).
- **`InvocationContext`:** **kept** as the execution `role` and made orthogonal to the new
  presentation flags (§10) — it does **not** collapse into presentation.
- **Event-log retention:** terminal-only, window > plausible disconnect; client falls back to
  `chat_messages` once events are pruned (§7, §11).
- **`exercise_research`:** stays a separate job type (deterministic, no live viewer, no chat
  output) — it rides the same `agent_jobs` substrate but not the chat-turn presentation/role, and is
  **exempt from the one-active-turn invariant** (it runs concurrently, multiple-pending-per-user;
  the §6 lock predicate excludes it — §16 M4).

**Resolved 2026-06-23 (during phase-1 implementation, by the author):**

- **Chat vs a running background (`close_day`) turn → reject/block, NOT queue (§6, §10, §16 Md6).**
  The deciding reason is **stale intent / "split mind,"** not just execution races (the runner already
  serializes execution): a `close_day` turn very likely **mutates the plan**, so a chat message the
  user composes *before* those mutations land would execute against a plan the user never saw —
  desyncing user and coach. Queueing has the same defect (the queued message runs post-mutation,
  out of sync), so it is rejected too. The user **waits** for the background turn to settle, then
  composes against fresh state. ⇒ the one-active-turn lock covers `chat_turn` **and** `close_day`,
  and the composer locks during both. (Confirms the §16 M4 `chat_turn`+`close_day` scope; the
  "index on `chat_turn` only" alternative is **rejected** — it would allow exactly this split-mind.)
- **`message_delta` → NOT streamed (§9, §16 Md2).** The live view stays **chips-only**; the reply
  text lands at `final` (the desired post-rehaul UX). Token-streaming was a pre-rehaul artifact; the
  now-dead delta-suppression plumbing (`route.ts:259`, `chatClient.ts:70`) can be removed.
- **Concurrent-execution / chat-fork bug → FIX it, don't defer (§16 M3).** No two agent turns may
  execute — or be composed against — concurrently for one user. Add the interim in-request chat lock
  in phase 2 so the bug is closed *before* phase 4 routes chat through the runner.
- **Stream-tail latency → `LISTEN/NOTIFY` (§8, §16 Md1).** Push new events to the open stream rather
  than poll faster, preserving today's real-time feel.
- **Lock design → Z (§4, §6, §16 M4).** Three mechanisms: a **`chat_turn`-only unique index** (fork
  prevention), a **per-user session-scoped execution advisory lock** the runner holds for each
  `chat_turn`/`close_day` (the *hard* no-concurrent-execution guarantee — multi-worker-safe, and
  auto-frees on a worker crash so recovery re-claims), and an **ack-level `close_day` check** (reject a
  chat send while a `close_day` is active — the stale-intent guarantee). Chosen over **scope-X** (index
  over `chat_turn`+`close_day`): X would over-restrict `close_day` (no two pending → backlogged
  day-closes need a chaining mechanism + a data-compliance migration) for no benefit, whereas Z gives
  the *same* hard no-concurrent-`close_day`-execution guarantee while leaving `close_day` enqueue
  **unchanged**. And over **scope-Y** (index-only, no execution lock): Y's no-concurrent guarantee would
  rely on the single-process runner (a topology accident), not the DB. `exercise_research` **exempt**
  (does not take the execution lock — runs concurrently).

## 15. Out of scope

- WebSockets (explicitly — SSE + durable log + poller + push is sufficient and simpler; WS doesn't
  survive background/close anyway).
- Changing agent-loop tool semantics or the prompt.
- Multi-device concurrent turns for one user (still one-at-a-time; a second device sees the same
  locked/resumable state, and the DB invariant enforces it).
- Mid-turn checkpoint/resume *within* `runAgent` (we re-run from scratch and rely on idempotent
  side effects, §7 — a true checkpoint is a larger change we don't need at n=1).
- The video feature's own design (see `2026-06-21-user-video-upload-design.md`); once this lands,
  the clip turn is just a normal long-running durable turn calling the `analyze_clip` tool — no
  clip-specific async job, proactive message, or backstop.

## 16. Review findings & open risks (2026-06-23 code-verified self-review)

A subagent sweep verified the §1–§3 claims against the current code (chat route, runner, stream
route, schema, tools). **The factual claims held** — confirmed: no per-user chat lock; the
`pg_try_advisory_xact_lock` is transaction-scoped and does not serialize execution; `recoverStuckJobs`
is boot-only, keys off `started_at` with no lease, and clears no events; the stream route ignores
`Last-Event-ID` and replays from `0`; `useJobDone` never reconnects; no `turn_id` exists anywhere.
The items below are gaps the verification *added*. Inline fixes are folded into the cited sections;
this is the consolidated list. **MAJOR** = correctness, close before building; **MEDIUM** =
UX/scoping decision to settle in design; **MINOR** = doc correction (folded in).

**Status (2026-06-23):** the UX/scoping decisions **Md1, Md2, Md6** and the timeline decision **M3**
are now **resolved** (see the "Resolved 2026-06-23" block in §14); **M4**'s scope is fully resolved
(`chat_turn`+`close_day` serialized; `exercise_research` exempt). **M1, M2** remain required
correctness fixes for the exactly-once phase (§7). **Md3, Md4, Md5, Md7** remain to be built into
their phases.

### MAJOR — correctness

- **M1 — the §7 idempotency audit is incomplete and its key example is broken.** `close_day`'s primary
  user-visible output, `proactive_chat_message`, is a bare `INSERT` with no dedup key
  (`tools/proactive-chat.ts:43-50`; `chat_messages` has no unique index, `schema.ts:79-81`). A
  recovered/re-run turn — the exact restart scenario this design targets — **appends a duplicate
  proactive message** and corrupts the `install_pwa` CTA, which reads `countProactiveForUser` *before*
  insert (`proactive-chat.ts:39-42`). The `turn_id`-keyed assistant upsert does **not** cover it
  (proactive rows are separate `source='proactive'` rows). Latent today; the redesign makes it
  systematic. **Required:** audit *every* INSERT-style mutation tool and make `proactive_chat_message`
  idempotent under re-run. *(Folded into §7.)*
- **M2 — terminal writes need optimistic concurrency.** `markJobDone`/`markJobFailed` update by `id`
  only, no status/attempt guard (`queries.ts:424-436`), so after a re-pend+re-claim an old attempt
  can clobber the new one. **Required:** attempt-guard terminal transitions and event appends
  (`… WHERE id=? AND attempt=?`); a superseded-attempt write is a no-op. Unify the clock too (terminal
  writes use app `new Date()`, `claimNextJob` uses DB `now()`). *(Folded into §7.)*
- **M3 — the no-fork lock does not protect chat until phase 4.** The partial unique index only
  constrains rows that exist; chat creates no `agent_jobs` row until execution moves to the runner.
  So gate (b) is inert for chat in phases 2–3 and the latent concurrent-chat fork bug (§1.3) survives
  until phase 4, despite §12 implying gates ship earlier. **Decision:** accept the timeline, or add an
  interim lightweight lock to the in-request path in phase 2. *(Folded into §12.)*
- **M4 — the §4 partial unique index can't ship as written; it breaks `exercise_research` and
  conflicts with existing data.** `ON agent_jobs(user_id) WHERE status IN ('pending','running')`
  constrains **every** job type, but `exercise_research` is enqueued **multiple-pending-per-user**
  (one per new exercise slug, `exercises/trigger.ts`), and `close_day` can be pending for several
  dates at once (`findActiveCloseDayJob` dedups only same-`(user,goal,date)` pending). So the index
  would (a) **fail to create** on existing data that already has >1 active job per user, and
  (b) **break** future `exercise_research` / multi-day `close_day` enqueues. It also contradicts
  §10/§14, which treat `exercise_research` as a *concurrent* background type — serializing
  fire-and-forget video research against a user's chat turn would be wrong. **Resolution:**
  (1) the one-active-turn invariant applies to **interactive + coach turns only** — scope the
  predicate to the serialized types, e.g.
  `WHERE status IN ('pending','running') AND type IN ('chat_turn','close_day')` (this resolves the
  §6↔§14 tension: §6.5's "chat and background turns share the invariant" means *coach* background
  turns, **not** `exercise_research`); (2) even then, `close_day` enqueue must move to
  one-active-per-user (today it allows multiple pending dates), and the index needs a
  **data-compliance step** — reconcile existing multi-active rows, then create (`CONCURRENTLY` in
  prod) — before it can be added; (3) the index **is the serialization lock** (behavior-bearing), so
  it lands with the **ack-gate phase** (§12 phase 2's gate work), *not* as a "safe schema" addition.
  The additive nullable/`attempt` columns ship first; the index is held. *(Folded into §4, §6, §12,
  §14.)* **Resolved → design Z (2026-06-23):** rather than the `chat_turn`+`close_day` index this
  finding proposed (scope-X), the lock is a **`chat_turn`-only index** (fork) + a **per-user
  session-scoped execution advisory lock** (hard no-concurrent-execution, multi-worker-safe) + an
  **ack-level `close_day` check** (no chat composed during `close_day`). Z gives the same hard
  guarantee with **no `close_day` enqueue change and no data-compliance migration** — so the index
  creates trivially clean. See §6.1 and the §14 "Resolved" block.

### MEDIUM — UX / scoping to settle

- **Md1 — stream-tail latency regression.** Signaling (§8) fixes *claim* latency, not *per-event
  delivery*; the stream tails the log on a 1 s poll, so chips/tokens land up to 1 s late vs today's
  real-time in-request stream. Resolve with `LISTEN/NOTIFY`-driven pushes or a sub-second active-tail
  poll. *(Folded into §8.)*
- **Md2 — surfacing `message_delta` is net-new UX, not a port.** Chat suppresses delta text
  end-to-end today; the reply lands at `final`. Streaming deltas adds token-by-token UX **and**
  per-token durable rows (write amplification). Decide deltas-streamed vs reply-at-`final`. *(Folded
  into §9.)*
- **Md3 — mid-turn recovery glitches the transcript.** Re-claim clears events and re-runs with new
  ids; dedupe-by-id keeps the stale attempt-1 render and stacks attempt-2 on top (trigger: deploy
  mid-turn). Carry `attempt` in frames; reset live state on attempt bump. *(Folded into §9.)*
- **Md4 — push-on-completion must be built, not reused.** §3/§11 list web push under "reuse," but it
  is wired only to the missed-report nag sweep (`notifications/sweep.ts:64,88`); `proactive_chat_message`
  sends no push. Delivering a completed background turn via push is net-new wiring.
- **Md5 — no watchdog for a turn stuck in `pending`.** Stale-`running` recovery and `TURN_MAX_MS`
  don't cover a never-claimed turn (dead runner thread / wedged overlap guard) → composer locked
  forever. Add a pending-age alarm. *(Folded into §7.)*
- **Md6 — phasing activates "close_day blocks chat" before its mitigation, and over-applies the
  "fork in intent" rationale.** Gate (b) ships phase 2; chat-priority + hint are phase 6. And a chat
  typed while a *background* job runs is not a fork. Reconsider queue-or-preempt for chat-vs-background.
  *(Folded into §10 and §12.)*
- **Md7 — decouple heartbeat from the watchdog.** A loop-driven heartbeat couples per-type
  `TURN_MAX_MS` to global `RECOVERY_STALE_MS`; a separate wall-clock liveness timer lets recovery stay
  fast regardless of turn length. *(Folded into §7.)*

### MINOR — doc corrections

- **m1 §7:** `exercise_research` dedupes on **slug only** (global cross-user/cross-goal library; no
  goal in the key, `schema.ts:242`), not slug+goal. *(Folded.)*
- **m2 §4:** assistant terminal metadata is `form/citations/videos/cta`; `photos` rides on the **user**
  row (`route.ts:148`). *(Folded.)*
- **m3 §5:** a hard `error` *event* is now converted to a persisted `CHAT_ERROR_FALLBACK_MESSAGE`
  (`route.ts:266-272`); only a *throw* past the loop persists nothing. The new design's "no coach row
  on hard failure" is a deliberate *change*. *(Folded.)*
- **m4 §4:** a turn **is** an `agent_jobs` row — `turn_id === agent_jobs.id` (uuid). *(Folded.)*
- **m5 §5:** budget-reject returns `200` (carries coach copy) but busy-reject returns `409` — the
  client must branch on both shapes. Keep the asymmetry but document it at the call site.
- **m6 §4:** `clipId` is forward-referenced from the video spec; not present in code yet. *(Folded.)*
- **m7 §5:** add an **idempotency key** to `POST /api/chat` — a lost ack → client retry → unique
  index → `409 busy`, but the turn is the user's *own*, so a naive client reads its own in-flight turn
  as a fork-reject. A client-supplied request id lets a retried identical send re-attach instead.
- **m8 §7:** `add_plan_item` replay onto a `skipped` row flips it to `planned` while leaving a stale
  `actual` (`plan.ts:224`) — minor inconsistency, not data loss (`done` rows are protected). *(Folded.)*

### Confirmed (not gaps), worth recording

- The resume protocol's cursor relies on `agent_job_events.id` (bigserial) **insertion order**, which
  is safe **because** of the one-writer-per-turn invariant (§6) — a turn is appended by a single
  sequential worker, so no commit-gap can strand a lower id behind a higher one. Worth stating as
  *why* the cursor is correct, not just that it is.
- `runAgent` genuinely has no checkpoint and recovery clears no events today (`loop.ts:179-180`,
  `recover.ts`) — so §7's "clear prior events on re-claim" and the attempt model are real net-new work,
  not tweaks to existing behavior.
