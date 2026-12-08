# Remove Legacy (In-Request) Chat Turn Path — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Delete the legacy non-durable (in-request streaming) chat path — the `chat.durableTurns` kill switch and every OFF branch it gates — making the durable ack + job-runner path the only path.

**Architecture:** The durable path (ack → `chat_turn`/`comeback_turn` job → turn-stream SSE) has been the prod path since 2026-06-27 and every OFF-path behavior has a durable twin in `src/server/jobs/handlers/chat-turn.ts` / `comeback-turn.ts`. The work is: (1) fill the identified durable-side test gaps and retarget shared-pre-agent-logic tests onto the ack path FIRST, so coverage never dips; (2) delete the server OFF branches + flag + config field; (3) delete the client SSE arm + prop threading and rewire the client tests that used the SSE seam; (4) sweep stale comments/docs and verify.

**Tech Stack:** Next.js 16 App Router, TypeScript strict, Vitest 4 + Testing Library (jsdom), Zod config schema, Drizzle (mocked in tests).

## Global Constraints

- **No real LLM or DB in tests** — mock at the module boundary (`vi.mock('@/server/llm/gemini', ...)`, `vi.mock('@/server/db/client', ...)`), per CLAUDE.md rule 9.
- **Config in unit tests** via `__setConfigForTests(...)` from `@/server/config`; reset with `__setConfigForTests(null)` in cleanup. Shared fixture: `tests/helpers/config.ts` (`testConfig()`), whose `chat: {}` section must keep parsing after the schema change.
- **Commits:** imperative mood, scoped prefix (`chat:`, `test:`, `config:`, `ui:`, `chore:`). No emoji.
- **Imports:** `@/...` alias always.
- Comments only where the *why* isn't obvious; do NOT leave comments that narrate the removal ("legacy path removed") — after this change, durable is simply *the* path, so reword surviving comments that say "DURABLE_CHAT_TURNS path" / "the durable path" / "OFF path" to describe the behavior, not the historical flag.
- `pnpm test` (host vitest), `pnpm exec tsc --noEmit`, and `pnpm lint` must pass after every task. `pnpm build` and `pnpm test:e2e` run once, in Task 5.
- The dev/e2e/prod YAMLs already run `durableTurns: true` — behavior in every environment must be byte-identical before and after this change (this is a dead-code removal, not a behavior change). The ONE deliberate behavior change: `sendChat`'s lost-ack network retry becomes unconditional (the OFF-path danger it guarded against no longer exists).

---

### Task 1: Retarget shared pre-agent coverage onto the ack path

The OFF-path route suites (deleted in Task 3) are today the only tests of SHARED route logic that survives the removal (it runs before the flag branch in `src/app/api/chat/route.ts`). Port that coverage into the ack suite so Task 3 can delete without a coverage dip. All new tests must pass against CURRENT code (the behavior already exists).

**Files:**
- Modify: `tests/app/api/chat-ack.test.ts` (extend; it already configures durable ON and mocks the queries module — follow its existing mock/fixture patterns)
- Read for assertions to port: `tests/app/api/chat-route-photos.test.ts`, `tests/app/api/chat-route-clips.test.ts`, `tests/app/api/chat-route-onboarding-goal.test.ts`
- Read for route truth: `src/app/api/chat/route.ts` (shared block = lines ~108–227)

**Interfaces:**
- Consumes: the existing `chat-ack.test.ts` harness (route POST invocation, `__setConfigForTests`, mocked `@/server/db/queries`, `@/server/photos/store`, `@/server/clips/store`).
- Produces: ack-path coverage that Task 3's deletions rely on. No production code changes.

- [ ] **Step 1: Add validation/ownership tests (port from the OFF suites, asserting on the ack response).** Add to `chat-ack.test.ts`:
  - 400 when a `photoId` is not owned (`getOwnedPhotos` returns fewer rows than requested)
  - 400 when message is empty AND no photos AND no clip
  - 200 ack (`{ turnId }`) when message is empty but photos attached
  - 400 when `photoIds` contains a duplicate
  - 400 when a `clipId` is not owned (`getOwnedClips` returns `[]`)
  - 400 when both `photoIds` (non-empty) and `clipId` are present (mutual exclusion)
  - 200 ack when message is empty but a clip is attached
- [ ] **Step 2: Add shared side-effect tests.** Add to `chat-ack.test.ts`:
  - clip send: `markClipSent(userId, clipId)` called, and the enqueued user row's `userMetadata.clip` equals `{ id, mime, durationSec }` (assert via the `enqueueChatTurnWithUserMessage` mock's args); the job `payload.clipId` is the clip id
  - photos: `photoIds` ORDER is preserved in `userMetadata.photos` regardless of the order `getOwnedPhotos` returns rows (use 2+ photos, return them reversed from the mock)
  - draft bootstrap: when `getSelectedGoal` first returns `undefined`, the route calls `startNewGoalDraft(userId)` and re-resolves; the enqueued user row carries the draft goal id (mock `getSelectedGoal` to return `undefined` then `{ id: 'draft-1', ... }`)
- [ ] **Step 3: Run the suite.** `pnpm exec vitest run tests/app/api/chat-ack.test.ts` — all pass (new tests pass against current code; if one fails, the port is wrong, not the route).
- [ ] **Step 4: Commit.** `git add tests/app/api/chat-ack.test.ts && git commit -m "test: cover shared pre-agent chat-route logic on the ack path"`

### Task 2: Fill durable-side coverage gaps in the job-handler suites

Behaviors that exist in the durable handlers but were only ever asserted through the OFF-path suites. All must pass against CURRENT code.

**Files:**
- Modify: `tests/server/jobs/handlers/chat-turn.test.ts` (extend; follow its existing harness — it mocks `runAgent`, queries, `watchClip`, `clipHasAnalysis`, `describeNewPhoto`, notifications helpers)
- Read for handler truth: `src/server/jobs/handlers/chat-turn.ts`
- Read for assertions to port: `tests/app/api/chat-route-clips.test.ts`, `tests/server/api/chat-notify-cta.test.ts`, `tests/app/api/chat-route-onboarding-goal.test.ts`

**Interfaces:**
- Consumes: existing `chat-turn.test.ts` mocks and job fixtures.
- Produces: gap coverage listed below. No production code changes.

- [ ] **Step 1: Add clip gap tests.**
  - "does not re-run the nudge when the clip already has an analysis": clip attached, overview `analyzable: true`, `clipHasAnalysis` mocked `true` → `runAgent` called exactly once
  - "a watchClip failure degrades gracefully": `watchClip` mock rejects → the turn still completes, reply persisted, no throw
- [ ] **Step 2: Add notify-CTA gap tests.**
  - "does NOT stamp enable_notifications on a partial reconcile": `listUnclosedDays` returns 3 before, 1 after → no `cta` on the reply
  - "does NOT stamp when the prompt is muted": `isNotifyPromptMuted` mocked `true` → no `cta`
  - "scopes the unclosed-days check to the payload goal": assert `listUnclosedDays` is called with the job `payload.goalId`
- [ ] **Step 3: Add plan_ready + reply-stamping gap tests.**
  - "does NOT stamp plan_ready when the plan count stays 0": `countPlanItems` 0 before and 0 after → no `cta`
  - "merges a cta with a form on one reply": final carries a `form`, comeback fully reconciled → the persisted reply metadata has BOTH `form` and `cta`
  - "falls back to the start-of-turn goal when the final carries no goalId": `runAgent` final yields `goalId: undefined` → reply row stamped with `payload.goalId`
- [ ] **Step 4: Run the suite.** `pnpm exec vitest run tests/server/jobs/handlers/chat-turn.test.ts` — all pass.
- [ ] **Step 5: Commit.** `git add tests/server/jobs/handlers/chat-turn.test.ts && git commit -m "test: fill durable chat-turn coverage gaps ahead of legacy-path removal"`

### Task 3: Delete the server OFF branches, the flag, and the config field

**Files:**
- Modify: `src/app/api/chat/route.ts` — delete the OFF branch (everything from the `// Flip photos to 'sent' BEFORE persisting...` comment at ~line 229 through the end of the `streamAgentSse(...)` call at ~line 494, i.e. the whole in-request tail of `POST`). `POST` now ends by unconditionally returning `ackChatTurn({...})` (drop the `if (durableChatTurnsEnabled())` wrapper). Remove now-unused imports (`runAgent` — keep `TRAINER_BUDGET_MESSAGE`, `streamAgentSse`, `describeNewPhoto`, `eyesModelId`, `watchClip`/`ClipOverview`, `clipHasAnalysis`, `savePhotoDescription`, `markPhotosSent`?? — NOTE: `markPhotosSent` is ALSO called inside `ackChatTurn`, keep it; verify each import against remaining usage, `tsc` + eslint will confirm). Also delete `CHAT_ERROR_FALLBACK_MESSAGE` if now unused, and the stale flag-explainer comments (lines ~55–59, ~210–214). Reword the `ackChatTurn` doc comment to stop referencing "DURABLE_CHAT_TURNS ON" (it is now just how POST /api/chat works).
- Modify: `src/app/api/chat/reconcile/route.ts` — delete the OFF branch (the `streamAgentSse` block, lines ~76–158) and the `if (durableChatTurnsEnabled())` wrapper; keep the durable branch as the unconditional body. Remove unused imports (`runAgent`, `db`, `chatMessages`, `streamAgentSse`, `toAgentRecentMessage`, `buildComebackOpenerPrompt`/`buildResumeOpenerPrompt` — CAREFUL: check whether the prompts are used by the durable handler instead; only remove what THIS file no longer uses). Update the route header comment (no more flag branching).
- Delete: `src/server/flags.ts` (its only export is `durableChatTurnsEnabled`).
- Modify: `src/server/agent/sse.ts` — delete `streamAgentSse` (last callers gone). `toAgentRecentMessage` is still used by the three job handlers: move it to a new file `src/server/agent/recent-messages.ts` (same implementation, same export name) and delete `sse.ts`; update the three handler imports (`chat-turn.ts`, `comeback-turn.ts`, `close-day.ts`).
- Modify: `src/app/(app)/chat/page.tsx` — remove the flag import; always resolve `findActiveChatTurn(...)`; stop passing `durableChatTurns` to `ChatPanel` (prop removed in Task 4 — for THIS task keep the prop pass if Task 4 hasn't landed? NO: Tasks run sequentially; Task 3 must leave the tree compiling. Therefore: in this task, pass `durableChatTurns={true}` literally where the flag was read (`chat/page.tsx`, `today/page.tsx`, `api/chat/history/route.ts` drops its conditional). Task 4 removes the props.)
- Modify: `src/app/(app)/today/page.tsx` — same: `durableChatTurns={true}`.
- Modify: `src/app/api/chat/history/route.ts` — remove the flag import and the conditional; always `findActiveChatTurn(...)`.
- Modify: `src/server/config/schema.ts` — remove `durableTurns` from the `chat` strictObject (keep `turnMaxMs`). strictObject means a YAML still carrying the key would FAIL to parse — so also:
- Modify: `config/app.dev.yaml`, `config/app.prod.yaml`, `config/app.e2e.yaml` — `chat: {durableTurns: true, turnMaxMs: 300000}` → `chat: {turnMaxMs: 300000}` (keep surrounding comments accurate; dev yaml has a comment at lines ~38 explaining durableTurns — reword to describe the turn stream, or drop).
- Delete: `tests/app/api/chat-route-photos.test.ts`, `tests/app/api/chat-route-clips.test.ts`, `tests/app/api/chat-route-onboarding-goal.test.ts`, `tests/server/api/chat-notify-cta.test.ts` (all OFF-path-only after Tasks 1–2; the heartbeat/disconnect tests in chat-route-photos die with `streamAgentSse`).
- Modify: `tests/server/api/chat-reconcile.test.ts` — delete the `durable flag OFF` describe block and the `durableChatTurnsEnabled` mock (module gone); keep the auth/terms gates + the durable block as the unconditional suite (un-nest if it references the flag).
- Modify: `tests/server/config/schema.test.ts` — drop `durableTurns: false` from the expected parse at ~line 35; add/keep an assertion that a config carrying `chat.durableTurns` now FAILS to parse (strictObject rejection) only if a similar unknown-key test pattern already exists in the file — otherwise just fix the expectation.
- Check: `grep -rn "durableChatTurnsEnabled\|from '@/server/flags'\|streamAgentSse" src/ tests/` returns nothing; `grep -rn "agent/sse" src/ tests/` returns nothing (any test mocking `@/server/agent/sse` must be updated to the new module path).

**Interfaces:**
- Consumes: Task 1–2 coverage.
- Produces: `POST /api/chat` always returns JSON (`{turnId}` / `{rejected}` shapes); `POST /api/chat/reconcile` always returns JSON (`{turnId}` / `{skipped:true}`); `src/server/agent/recent-messages.ts` exports `toAgentRecentMessage` (exact same signature). Task 4 relies on the JSON-only contract.

- [ ] **Step 1: Make the code changes above** (routes, flags.ts, sse.ts split, pages, history route, schema, 3 YAMLs).
- [ ] **Step 2: Update/delete the test files above.**
- [ ] **Step 3: Verify.** `pnpm exec tsc --noEmit && pnpm lint && pnpm test` — all green. Grep checks from the Files list return empty.
- [ ] **Step 4: Commit.** `git add -A && git commit -m "chat: remove the legacy in-request turn path (durableTurns kill switch retired)"`

### Task 4: Delete the client SSE arm and the prop threading; rewire client tests

**Files:**
- Modify: `src/ui/chat/chatClient.ts` — delete `streamChat`, `streamReconcile`, `consumeSse`; collapse `ChatSendResult` to remove the `{kind:'sse'}` arm (either keep the discriminated union with only `'ack'` or simplify `sendChat` to return `ChatAck` directly — prefer returning `ChatAck` directly and renaming nothing else; update the doc comments). `sendChat`: drop the `opts` parameter and make the single network-error retry unconditional (the OFF path it protected is gone — keep the "one retry, same requestId" behavior and comment WHY it's safe: the ack route dedups by requestId). The content-type branch: server now always returns JSON — treat a non-JSON response as `throw new Error('HTTP <status>')`.
- Modify: `src/ui/chat/useChatStream.ts` — remove the `durableChatTurns` option (and `opts` plumbing where it becomes empty — keep `initialActiveTurnId`); delete `runReconcileInRequest` and the `streamReconcile` import; `runReconcile` always uses `ackReconcile`; delete the `result.kind === 'sse'` consume arm and adjust to the new `sendChat` return shape; the send call drops `{ retryOnNetworkError }`. Reword comments that explain the flag gate.
- Modify: `src/ui/chat/ChatPanel.tsx`, `src/ui/today/TodayClient.tsx`, `src/ui/today/TodayList.tsx`, `src/ui/today/ExerciseChatSheet.tsx` — remove the `durableChatTurns` prop (type + default + threading). ChatPanel's `if (durableChatTurns) refetchRunningJobs()` (~line 174) becomes unconditional.
- Modify: `src/app/(app)/chat/page.tsx`, `src/app/(app)/today/page.tsx` — drop the `durableChatTurns={true}` passes added in Task 3.
- Tests:
  - `tests/ui/chat/chatClient.test.ts` — delete the `streamChat` describe (3 tests) and `sendChat`'s SSE-branch tests ("returns SSE result...", "throws on non-OK non-JSON" → keep/adapt the non-JSON-throw test to the new contract); adapt retry tests: "does NOT retry by default" is deleted (retry now unconditional); "retries ONCE with the SAME requestId" stays but without the opt-in arg; keep `applyEvent`, `ackReconcile`, `turnEventToServerEvent` blocks unchanged.
  - `tests/ui/chat/useChatStream.retryGate.test.tsx` — delete the OFF-path no-retry test; keep the retry-once test (drop the `durableChatTurns: true` opt).
  - `tests/ui/chat/useChatStream.dangling.test.tsx` — the SSE dangling scenarios die with the SSE arm. Port the surviving concern to the ack seam: "a sendChat rejection surfaces the error note and settles busy" (mock `sendChat` to reject) — the stream-resolves-without-final case is now the turn stream's job (already covered by useChatStream.sync/errorTerminal); delete what has a durable twin, keep the file only if a distinct behavior remains, else delete the file.
  - `tests/ui/chat/useChatStream.form.test.tsx` — flag-independent `submitForm` behavior: rewire the `sendChat` mock from the SSE shape to the ack shape (`{ kind: 'ack', ack: { kind: 'turn', turnId: 't1' } }` — or plain `ChatAck` per the new return type) and assert the same request-body/form-clearing behavior; settlement now defers to the turn stream, so where a test awaited the SSE final to assert post-send state, mock `useTurnStream`'s module (see `useChatStream.durable.test.tsx` for the established pattern) or assert the pre-settlement state.
  - `tests/ui/chat/useChatStream.proactive.test.tsx` — rewire the send seam the same way (proactive buffering is keyed off busy, which the durable path holds until the turn stream terminal — follow the `useChatStream.durable.test.tsx` harness); delete the `runReconcile` OFF-path describe (8 tests, covered by comeback-turn handler tests + the ChatPanel durable reconcile tests); keep the `appendProactive` block unchanged.
  - `tests/ui/chat/ChatPanel.form.test.tsx` — rewire its fetch stub from SSE to the JSON ack (assertions are render + request-body, flag-independent).
  - `tests/ui/chat/ChatPanel.welcome.test.tsx` — drop the `durableChatTurns={false}` props (useChatStream is fully mocked there; no behavior change).
  - `tests/ui/chat/ChatPanel.reconcile.test.tsx` — delete the OFF-path test ("still streams opener in-request"); drop prop passes.
  - `tests/ui/chat/ChatPanel.durable.test.tsx` — delete its one OFF-path test (~lines 172–190, `sendChat` mock returning `kind:'sse'`); adapt any `sendChat` mock shapes to the new return type; drop prop passes.
  - `tests/ui/today/ExerciseChatSheet.test.tsx` — drop `durableChatTurns` prop usage.
- Check: `grep -rn "durableChatTurns\|streamChat\b\|streamReconcile\|runReconcileInRequest\|kind: 'sse'\|kind:'sse'" src/ tests/ e2e/` returns nothing.

**Interfaces:**
- Consumes: Task 3's JSON-only route contract.
- Produces: `sendChat(body): Promise<ChatAck>` (retry built-in); `useChatStream(initial, onProactive?, opts?: { initialActiveTurnId?: string })`.

- [ ] **Step 1: Make the client code changes** (chatClient, useChatStream, 4 components, 2 pages).
- [ ] **Step 2: Rewire/delete the client tests per the list.**
- [ ] **Step 3: Verify.** `pnpm exec tsc --noEmit && pnpm lint && pnpm test` — all green; grep check empty.
- [ ] **Step 4: Commit.** `git add -A && git commit -m "ui: drop the legacy SSE chat path and the durableChatTurns prop threading"`

### Task 5: Comment/doc sweep + full verification

**Files:**
- Sweep: `grep -rni "DURABLE_CHAT_TURNS\|durable path\|OFF path\|OFF-path\|in-request" src/ --include="*.ts" --include="*.tsx"` — reword each surviving comment to describe current behavior without referencing the retired flag or the deleted path (files known to carry them: `src/ui/chat/historyItems.ts`, `src/server/db/queries.ts` (~482), `src/ui/turns/useTurnStream.ts`, `src/ui/chat/ChatThread.tsx`, `src/server/jobs/handlers/chat-turn.ts` header, `src/app/api/jobs/running/route.ts`, `src/app/api/chat/proactive/route.ts`, `src/ui/chat/useChatStream.ts`, `src/app/api/chat/history/route.ts`). Judgment call per comment: many just say "durable turn/log" generically — those are fine; only fix ones implying a flag or an alternative path still exists.
- Modify: `CLAUDE.md` — update the durable-turns mentions: the config field `chat.durableTurns` no longer exists; the ack + runner path is the only chat path. (Small, surgical edits to the Status and gotcha sections that reference DURABLE_CHAT_TURNS.)
- Check: `docs/superpowers/specs/2026-06-22-durable-agent-turns-design.md` needs no edit (historical design doc), but append a one-line status note at the top if a status header already exists in the file.

- [ ] **Step 1: Sweep comments + CLAUDE.md.**
- [ ] **Step 2: Full verification.** `pnpm exec tsc --noEmit && pnpm lint && pnpm test && pnpm build` all green, then `pnpm test:e2e` (needs Docker; a first-run flake on the session-review timing budget → rerun once before investigating, per CLAUDE.md).
- [ ] **Step 3: Commit.** `git add -A && git commit -m "chore: sweep stale legacy-turn-path comments and docs"`
