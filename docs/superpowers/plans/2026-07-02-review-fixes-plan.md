# 2026-07-02 Comprehensive-review fixes

Fixes for the confirmed findings of the 2026-07-02 six-dimension app review. Branch `worktree-review-fixes` off `main`. Baseline: 1907 unit tests passing.

## Global Constraints

- Follow repo CLAUDE.md conventions exactly: `@/...` imports, server-only code stays under `src/server/`, Polish UI strings ONLY in `messages/pl.json`, English identifiers/enums, no emoji in code/commits, commit prefixes (`db:`, `agent:`, `ui:`, `chat:`, `ops:`/`infra:`, `i18n:`).
- No new dependencies. No new abstractions/layers.
- Tests: host-side Vitest, mock at the module boundary (`vi.mock('@/server/db/client', ...)`, `vi.mock('@/server/llm/gemini', ...)`); NEVER a real DB or LLM. `tests/setup.ts` has `afterEach(cleanup)`; `globals: false` (import `describe/it/expect` from vitest).
- Migrations: edit `src/server/db/schema.ts`, run `pnpm db:generate`, then hand-edit the generated SQL if a backfill is needed. Migrations must be safe on NON-EMPTY production data (live users).
- Time rule: never compare a JS `Date` (ms precision) against a PG `timestamptz` (µs precision) — node-postgres truncates µs→ms on read. Compare server-side in SQL or match by id. This class of bug has bitten this repo three times.
- Every task: write tests first where practical (TDD), run the targeted test files AND `pnpm exec tsc --noEmit`, then commit with a scoped-prefix imperative message.

## Task 1: db: workbook_notes user scoping + GDPR deletion/export coverage

**Problem (CRITICAL):** `workbook_notes` (`src/server/db/schema.ts:210-219`) has no `user_id` column and no FK; account deletion (`src/server/account/delete.ts`, a single `DELETE FROM user` relying on FK cascade) leaves every note row orphaned forever — a GDPR right-to-erasure violation for free-form coaching prose. The table is also missing from `scripts/export-user-data.ts` (right-of-access gap).

**Changes:**
1. `src/server/db/schema.ts` — add to `workbookNotes`: `userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' })`. Keep `goalId` deliberately un-FK'd (notes survive goal archival by design — keep the existing comment, update it to note user-cascade).
2. Find the insert path (the `append_note` tool → its query helper in `src/server/db/queries.ts`) and stamp `userId` from the invocation context. Update any other readers/writers as needed to compile.
3. Migration: run `pnpm db:generate`, then HAND-EDIT the generated SQL into this safe sequence: `ADD COLUMN user_id text` (nullable) → `UPDATE workbook_notes SET user_id = g.user_id FROM goals g WHERE workbook_notes.goal_id = g.id` → `DELETE FROM workbook_notes WHERE user_id IS NULL` (orphans of already-deleted goals are unattributable and must go) → `ALTER COLUMN user_id SET NOT NULL` → add the FK with `ON DELETE CASCADE`. Verify the journal/meta files are consistent with drizzle's expectations.
4. `scripts/export-user-data.ts` — add `workbook_notes` to the export, selected by `user_id`.
5. Tests: update existing workbook-note/compaction tests for the new column; add a test asserting the insert helper stamps `userId`.

## Task 2: db: fix markProactiveRead µs-vs-ms re-delivery bug

**Problem (MAJOR):** `markProactiveRead` (`src/server/db/queries.ts:1034-1066`) bounds with `lte(chat_messages.created_at, upTo)` where `upTo` is a read-back JS Date (ms-truncated), while stored `created_at` keeps µs — so the newest delivered proactive message is never marked read. Result: duplicate re-delivery on every poll edge + a stuck unread badge. Same bug class as the two already-fixed compaction bugs.

**Changes:**
1. Replace the `upTo?: Date` timestamp bound with exact-id marking: the caller (`src/app/api/chat/proactive/route.ts` ~line 61) already has the delivered rows — add `id` to its SELECT and pass `rows.map(r => r.id)`. In `markProactiveRead`, use `inArray(chatMessages.id, ids)` (keep the `userId`/`source='proactive'`/`isNull(readAt)`/goal conditions as defense-in-depth).
2. Preserve the no-bound path (mark ALL unread proactive) used by the chat page-load caller (`src/app/(app)/chat/page.tsx`) — when ids are omitted, behavior is unchanged.
3. Tests: both paths; a regression test documenting the µs-vs-ms class (comment referencing the fixed compaction CAS precedent at queries.ts ~786).

## Task 3: ui: StructuredForm submits displayed defaults

**Problem (MAJOR):** A question with a model-supplied `default` renders the default as the input value (`src/ui/chat/StructuredForm.tsx:274`), but `answers` initializes to `{}` and `submit()`/`hasNonPhotoAnswer` skip untouched keys — so the displayed default is never submitted, and a single-question form with a default dead-ends with a disabled submit button.

**Changes:**
1. Check `src/server/agent/types.ts` for every question type that carries `default` (at minimum `NumberQuestion`). Seed the `answers` state at mount (`useState` initializer) with `{ value: q.default }` for every question whose `default` is defined.
2. User edits must still win (they will — seeding is initial state only). `canSubmit` and `submit()` then work unmodified.
3. Tests (Testing Library, follow the Base-UI `aria-labelledby` gotcha from CLAUDE.md): number question with default → submit enabled and payload contains the default; user-changed value overrides; question without default unchanged.

## Task 4: agent: don't finalize a turn on send_user_message when a write failed in the same round

**Problem (MAJOR):** In `src/server/agent/loop.ts`, when the model batches a failing write tool (e.g. `set_plan_day` rejected by a safety validator) together with `send_user_message` in one round, the corrective prompt is queued (~line 493) but the terminal-send block (~line 498) immediately yields `final` with the model's text and returns — the user is told "saved!" while the write failed, and the model never sees the corrective.

**Changes:**
1. In the terminal-send block: if this round queued corrective prompts for a failed tool (`correctivePrompts.length > 0`), do NOT finalize. Append a tool-response for the `send_user_message` call telling the model the message was NOT delivered because a write in the same round failed, instructing it to fix the write and call `send_user_message` again. Continue the loop so the corrective round runs.
2. Keep the conversation valid for both providers: every streamed tool call must get a tool response in `messages` (study how the loop currently appends tool results).
3. Loop-safety: existing caps (`MAX_IDENTICAL_FAILURES`, `writeFailuresNoProgress`, `consecutiveEmptyArgsFailures`, iteration cap) must still terminate a model that never recovers. Do not add new cap machinery.
4. Tests in `tests/server/agent/loop.test.ts` (canonical mock pattern lives there): (a) batch [failing write, send_user_message] → no `final` with the success text, next model call receives the corrective + the not-delivered tool response; (b) model then fixes the write and re-sends → `final` with the new text; (c) a lone successful `send_user_message` still finalizes exactly as before.

## Task 5: chat: requestId idempotency must cover completed turns

**Problem (MINOR but billed):** `findActiveChatTurnByRequestId` (`src/server/db/queries.ts` ~646) matches only `pending|running`. A lost-ack client retry that lands after the turn completed finds nothing and enqueues a duplicate turn — duplicate user message + a second LLM-billed run.

**Changes:**
1. Extend the requestId lookup so a retry re-attaches to a TERMINAL (`done`, and decide `failed` — see below) chat_turn for the same user with the same `request_id`, bounded to a recent window (e.g. created within the last 10 minutes) to keep the index usage sane.
2. INVESTIGATE FIRST and document in your report: (a) verify the ack path (`src/app/api/chat/route.ts` ~525) returns something the client can stream for an already-terminal turn — the turn-stream SSE replays persisted `agent_job_events` including the final event, confirm this works for a `done` job; (b) check how the client's deliberate `retryFailedTurn` (`src/ui/chat/useChatStream.ts`) sets requestId — if a user-initiated retry reuses the SAME requestId, then matching `failed` turns would break deliberate retries, so exclude `failed` from the dedup; if it generates a fresh requestId, include `failed`. Pick the minimal correct rule and say why.
3. Tests for the chosen lookup rule (fresh vs stale window, done vs failed).

## Task 6: ops: llm_calls(ts) index + missing rate limits

**Problem:** (a) The global-budget sum (`getTotalLlmSpendSince`, filters on `ts` only) seq-scans `llm_calls` — the only index is `(user_id, ts)` — and runs after every loop iteration (up to ~25×/turn). (b) `/api/feedback` (accepts 5 MB multipart), `/api/push/subscribe`, `/api/push/unsubscribe`, `/api/cta/mute` have no rate limit while every sibling write route does.

**Changes:**
1. `src/server/db/schema.ts` — add `index('llm_calls_ts_idx').on(t.ts)` to `llmCalls`; `pnpm db:generate` (plain index, no hand-editing needed; do NOT use CONCURRENTLY — boot-time migrator, table is small today).
2. Add per-user `rateLimit()` guards to the four routes, mirroring the existing pattern (see `src/server/ratelimit.ts` and how `chat`/`photos`/`sessions` routes call it — same key style `feedback:${userId}` etc., same 429 response shape). Pick windows consistent with the existing constants: feedback ~5/10 min, push subscribe/unsubscribe ~10/min, cta/mute ~30/min.
3. Tests per the existing route-test patterns (429 after limit, per-user keying).

## Task 7: ops: graceful shutdown + fail-safe accounting + durable-path budget gate + audit goalId

**Problems:** (a) No SIGTERM handler anywhere — a deploy kills the container mid-turn; the recovery sweep reclaims it only after ~90s (`RECOVERY_STALE_MS`), wedging that user's composer. (b) `recordLlmCall` (loop.ts ~308) and the `agent_audit` insert (loop.ts ~389) are awaited uncaught — a transient DB blip after an expensive LLM call fails the whole turn AND drops the spend record (wrong failure direction for bookkeeping). (c) The durable chat path (`src/server/jobs/handlers/chat-turn.ts` ~158) runs `describeNewPhoto` without the `assertLlmAllowed` budget re-check that the non-durable route has (`src/app/api/chat/route.ts` ~279). (d) The central audit insert stamps the stale pre-turn `input.goalId` instead of the refreshed `activeGoalId`, losing goal attribution for the onboarding turn that creates the goal.

**Changes:**
1. Register a SIGTERM (and SIGINT) handler where the runner starts (`src/instrumentation.ts` / wherever `startRunner()` is called; guard against double-registration under HMR): stop claiming new jobs (`stopRunner()`), then give the in-flight job a bounded grace period to finish; if the grace expires, requeue the in-flight job (`requeueJob` exists in the runner/queries) so the next boot picks it up immediately instead of waiting out the 90s stale sweep. Then let the process exit. Keep it simple — no new config vars unless one already fits.
2. Wrap `recordLlmCall` and the central `agent_audit` insert in try/catch → `log.error` and continue. A bookkeeping failure must never fail the turn; the error log is the loud signal.
3. Gate `describeNewPhoto` in `chat-turn.ts` behind the same budget check + budget-exceeded handling semantics as the non-durable route (study route.ts ~279 and mirror the skip/error behavior exactly).
4. Audit insert: `goalId: activeGoalId ?? input.goalId ?? null`.
5. Tests: loop tests for (2) (mock insert rejection → turn still completes, error logged) and (4); a chat-turn handler test for (3); (1) is testable via `runnerTick`/`stopRunner` exports if a pattern exists — otherwise keep the handler thin and document manual verification in the report.

## Task 8: ui: frontend polish batch

**Problems:** (a) `ChartCard.tsx:58` renders the raw technical error ("Błąd ładowania: HTTP 500"). (b) `api/chat/proactive/route.ts` ships the whole `metadata` object; the client consumes only `{cta, form, citations, videos}`. (c) `StructuredForm.tsx` hardcodes "Tak"/"Nie" (lines ~319/324) and the "Notatka..." placeholder (~219) — violates the pl.json rule; `Chat.boolYes`/`Chat.boolNo` keys already exist (used by `Message.tsx:217`). (d) `RestTimerProvider.tsx:106-116` decrements a fixed −1 per `setInterval` tick — on a throttled phone tab the rest period runs long and the alarm fires late.

**Changes:**
1. ChartCard: drop the `: {error}` suffix from the user-visible string; keep the detail in a `console.error`/log only.
2. Proactive route: project `metadata` to exactly the keys the client reads (check `ChatPanel.tsx` ~204 and mirror the history-load path's intent). Omit the key when empty, as now.
3. StructuredForm i18n: use `t('boolYes')`/`t('boolNo')` for the radio labels; add a new `messages/pl.json` key under the Chat namespace for the note placeholder ("Notatka...") and use it.
4. RestTimerProvider: derive the countdown from wall clock — store an `endAt` epoch when (re)starting, compute `remaining = max(0, ceil((endAt - Date.now())/1000))` each tick; pause/resume must adjust `endAt` by the paused duration. Alarm fires when wall-clock remaining hits 0. Keep the existing wake-lock behavior.
5. Tests: i18n rendering of the bool labels; timer derivation (vi.useFakeTimers — assert a late tick catches up instead of undercounting); proactive route projection.

## Task 9: jobs: bounded cross-user runner concurrency (K=5)

**Problem (MAJOR, design decision now made):** The runner dispatch is accidentally GLOBAL-serial: `runnerTick` (src/server/jobs/runner.ts) awaits `processOneJob()` in a serial loop and `safeTick` is non-reentrant, so at most one job executes process-wide. With `DURABLE_CHAT_TURNS=true` every interactive chat turn is a job — user B waits up to TURN_MAX_MS (5 min) behind user A's turn. The per-user serialization (advisory locks) is the DESIGNED behavior and must be preserved; the global single-lane dispatch is the accident to remove.

**Target:** up to 5 jobs running concurrently across DIFFERENT users; same-user execution stays strictly serial. Jobs are I/O-bound (LLM streaming), so per-slot overhead is ~one pinned DB connection + timers; CPU is not the constraint.

**Changes:**
1. `runner.ts`: replace the serial drain with a slot-pool dispatcher. `JOB_CONCURRENCY = 5` as a constant next to the other runner constants (no new env var). Shape: the tick claims-and-launches while free slots remain (claim loop stays non-reentrant via the existing `running` guard); each launched job runs the existing `dispatchWithHeartbeat` (unchanged per-job semantics: heartbeats, TURN_MAX_MS watchdog, terminal writes) as a pooled promise; job completion frees its slot and triggers one more tick (completion-chained re-claim, so queued work starts immediately rather than on the next poll).
2. **Per-user exclusion at claim time — verify the lock reasoning and document it:** `claimNextJob` takes `pg_try_advisory_xact_lock(hashtext(user_id))` while a RUNNING job holds the session-level exec lock on the same key (exec-lock.ts). Postgres advisory session locks and xact locks share one lock space, so the try-xact-lock for a user with a running job FAILS → `SKIP LOCKED`-style skip → the claimer moves to another user's job. Confirm this against the actual lock keys used by both sites (they must be identical expressions), document it at the claim site, and cover it: unit-test what's mockable, and add a real-PG case to the opt-in integration suite (tests/integration/*.itest.ts) proving two same-user jobs never run concurrently while two different-user jobs do.
3. The exec-lock contention path (`acquireUserExecLock` returns null → `requeueJob`) was previously unreachable single-process; it becomes reachable (claim raced the exec-lock release). Verify it stays a benign requeue-and-retry, and that it cannot hot-loop (the claim-time xact-lock exclusion in (2) should make it rare — reason through the window and state it in the report).
4. Drain (Task 7 interplay): `inFlightJob` single-slot tracking becomes a set/map. SIGTERM: stop claiming, grace (keep 8s) for ALL in-flight jobs, then `requeueRunningJob` each straggler (attempt-guarded, already exists). The wait loop's `running || inFlightJob !== null` condition generalizes to the set.
5. `src/server/db/client.ts`: pool `max` 10 → 20 (5 pinned exec-lock connections + 5 active loops' queries + SSE pollers + page loads). Comment the sizing rationale.
6. Preserve: chat_turn claim priority; comeback_turn ordering for a user (same-user serialization covers it); the recovery sweep / research reconcile / nag sweep stay on the tick cadence OUTSIDE the pool (they are not jobs); `exercise_research`'s deliberate exec-lock skip now yields real research/chat concurrency for the same user — that matches spec §14's intent, note it.
7. Tests (runner unit tests exist, ~42): slot cap respected (6 ready jobs from 6 users → exactly 5 dispatch, 6th starts when one finishes); same-user stays serial; completion-chained claim; drain requeues all in-flight stragglers; existing serial-behavior tests updated deliberately (not deleted) where they encoded the old single-lane assumption.

## Out of scope (deliberate design decisions, NOT part of this plan)
- `web_fetch` egress allowlist (security posture decision).
- `agent_audit` jsonb scrub-on-delete stance (retention policy decision).
- DB pool sizing, `workbook_notes` retention, provider-neutral tool schema types.

## Final verification

Full `pnpm test`, `pnpm exec tsc --noEmit`, `pnpm lint`, `pnpm test:e2e`; whole-branch review before merge.
