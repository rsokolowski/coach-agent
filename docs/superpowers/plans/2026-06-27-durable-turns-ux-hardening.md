# Durable Turns — UX Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the five rough edges the first prod session surfaced after durable chat turns went live: the "looked lost" reopen gap, the comeback opener re-answering a just-answered question, the doubled "working" indicator, the missing queue view, and the context-free working label.

**Architecture:** Adopt the spec's §10 presentation split. A **live-tailed** turn — the user's own `chat_turn` — renders as an in-bubble streaming card and re-attaches on reopen. **Background** turns — `close_day` and the new `comeback_turn` (the comeback/resume opener) — run on the durable runner, surface in a **bottom background-activity strip** (with a per-job label) plus a **queue list**, and deliver their message through the existing proactive poller when done. The opener stops being an in-request SSE bypass: it becomes an advisory-lock-**serialized** `comeback_turn` that queues *behind* the active turn, so its history snapshot already contains the prior reply and it cannot re-answer.

**Tech Stack:** Next.js 16 App Router, React 19, Drizzle/pg (Postgres 16), Vitest 4 (jsdom, mocked DB/LLM) + Testcontainers integration suite (`pnpm test:integration`), Playwright e2e (`pnpm test:e2e`), next-intl (Polish).

## Global Constraints

- **No DB migration.** `comeback_turn` is a new `agent_jobs.type` string value only; `chat_messages.turn_id`, the `chat_messages_assistant_turn_uq` partial index, and `source` all already exist. Do not add a migration or a unique index. Fork-prevention for `comeback_turn` is an explicit ack-time guard (mirroring `findActiveCloseDayJob`), not a DB constraint.
- **Presentation split (spec §10):** `chat_turn` = live-tailed (in-bubble card; re-attached on reopen). `close_day` + `comeback_turn` = background (bottom strip + queue; delivered via the proactive poller, `source='proactive'`). A turn appears in exactly ONE surface — never both (this is the #1 fix).
- **Durable invariants must hold:** at most one in-flight `chat_turn` per user (existing `agent_jobs_one_active_per_user` index — untouched); serialized types execute under the per-user session advisory lock (`isSerializedType`); the assistant reply is written **once** via `upsertAssistantTurnMessage` keyed by `turn_id` (idempotent under re-claim); reply-at-`final` (no `message_delta`).
- **Polish UI strings live exclusively in `messages/pl.json`** under `Chat`. No hardcoded Polish in components. English meta (code identifiers, job-type enums, comments); Polish content (user strings, opener prompt).
- **Neutral labels.** Overdue/unclosed days do NOT imply a break — a user may simply have forgotten to log. Working/queue labels must read neutrally: use "zaległe dni" / "uzupełnia" / "zamyka dzień {date}", NOT "przerwa" / "powrót" / "po przerwie".
- **No real LLM or DB in unit tests.** Mock at the module boundary. Real-Postgres behavior goes in the Testcontainers integration suite (`tests/integration/*.itest.ts`, `pnpm test:integration`).
- **Trainer mock to keep in sync:** `src/server/llm/providers/mock.ts` (registry path, `LLM_MOCK=true`) already has a `comeback_opener` branch keyed off the opener prompt wording — verify it still fires after the route change. `gemini-mock.ts` is the reference twin.
- **`getActiveGoal` vs `getSelectedGoal`:** the comeback opener is a LIFECYCLE path → keep `getActiveGoal` (the reconcile route does today). The chat page loader is a VIEW path → keep `getSelectedGoal`. The opener writes its proactive row to its (active) goal, exactly like `close_day`'s `proactive_chat_message`; the poller's selected-goal scoping is unchanged.
- **Commits:** imperative, scoped prefix (`chat:`, `agent:`, `ui:`, `db:`, `i18n:`, `test:`). No emoji in code or commits.

---

## File Structure

**Server**
- `src/server/db/queries.ts` — `findActiveChatTurn` (T1); `findActiveComebackJob` (T2); `upsertAssistantTurnMessage` gains a `source` param (T2).
- `src/server/jobs/enqueue.ts` — `enqueueComebackTurn` (T2).
- `src/server/jobs/handlers/comeback-turn.ts` — **new**: `runComebackTurn` writing a `source='proactive'` reply (T2).
- `src/server/jobs/runner.ts` — `isSerializedType` + `dispatchJob` add `comeback_turn` (T2).
- `src/app/api/chat/reconcile/route.ts` — flag-branch: ack-enqueue when ON, in-request SSE when OFF (T2).
- `src/app/api/jobs/running/route.ts` — add `status`, include `comeback_turn` (T3).
- `src/app/(app)/chat/page.tsx` — resolve + pass the active chat turn (T1).

**Client**
- `src/ui/chat/useChatStream.ts` — `initialActiveTurnId` seed (T1); `runReconcile` flag-branch (T2/T3); `ProactiveMessage` + `flushProactive` carry `form`/`citations`/`videos` (T3).
- `src/ui/chat/chatClient.ts` — `ackReconcile` (keep `streamReconcile` for OFF) (T2).
- `src/ui/chat/ChatPanel.tsx` — pass the seed (T1); extend `working` to include `comeback_turn` (T3); bottom strip = background activity + labels (T4); queue list (T5); forward `form` off proactive metadata (T3).
- `src/ui/chat/ChatThread.tsx` + `Message.tsx` — in-bubble working-label prop (T4).
- `src/ui/jobs/useRunningJobs.ts` — `RunningJob` gains `status` (T3).
- `src/ui/jobs/jobLabels.ts` — **new**: `jobLabel(job, t)` neutral Polish labels (T4).
- `messages/pl.json` — `Chat` queue/label strings (T4).

**Tests**
- `tests/integration/durable-comeback.itest.ts` — **new** (T2).
- Unit tests colocated under `tests/...` mirroring source.
- `e2e/walkthrough.spec.ts` — reopen-working + background opener no-duplicate (T6).

---

## Interfaces (cross-task contract)

- **T1:** `findActiveChatTurn(userId): Promise<string | null>` (newest active pending|running **chat_turn** id — background turns are NOT rehydrated in-bubble). `useChatStream(initial, extraBody?, opts?)` where `opts` gains `initialActiveTurnId?: string`. `ChatPanel` gains `initialActiveTurnId?: string`.
- **T2:** `agent_jobs.type === 'comeback_turn'`; payload `{ role:'comeback_opener'; resume:boolean; goalId:string }`; `enqueueComebackTurn(args): Promise<string>`; `findActiveComebackJob(userId): Promise<boolean>`; `runComebackTurn(job, signal?)` (writes `source='proactive'`); `upsertAssistantTurnMessage(args & { source?: 'chat' | 'proactive' })`; reconcile route returns `{ turnId }` / `{ skipped: true }` (ON) or SSE (OFF); client `ackReconcile(resume)`.
- **T3:** `RunningJob` gains `status: 'pending' | 'running'`; `ProactiveMessage` gains `form?`/`citations?`/`videos?`; `working` (proactive-delivery edge) includes `comeback_turn`.
- **T4:** `jobLabel(job: { type: string; date: string | null }, t): string` (neutral).

---

### Task 1: Chat-turn reopen rehydration (#3)

**Why first:** Linchpin for the "looked lost" symptom on the user's own reply, and its seed path is reused by nothing else but is the cleanest standalone fix. Background turns are handled by the bottom strip (T4), so this task is **chat_turn only**.

**Files:** Modify `src/server/db/queries.ts`, `src/app/(app)/chat/page.tsx`, `src/ui/chat/ChatPanel.tsx`, `src/ui/chat/useChatStream.ts`. Test: `tests/server/db/find-active-chat-turn.test.ts`, `tests/ui/chat/useChatStream.rehydrate.test.tsx`.

- [ ] **Step 1: Failing query test** — `findActiveChatTurn` queries `agent_jobs` for `userId`, `type='chat_turn'`, `status in ('pending','running')`, newest-first, `limit 1`; returns the id or `null`. Mock `@/server/db/client`.

- [ ] **Step 2: Run, verify it fails.**

- [ ] **Step 3: Implement** in `queries.ts` after `findActiveChatTurnByRequestId` (~line 636):
```ts
// The user's active (pending|running) chat_turn id, for the chat page loader to re-attach the
// resumable stream + show the in-bubble working card on reopen (spec §11, the "looked lost"
// fix). chat_turn ONLY — background turns (close_day/comeback_turn) surface via the bottom
// running-jobs strip, not an in-bubble bubble. At most one by the unique index.
export async function findActiveChatTurn(userId: string): Promise<string | null> {
  const rows = await db
    .select({ id: agentJobs.id })
    .from(agentJobs)
    .where(and(
      eq(agentJobs.userId, userId),
      eq(agentJobs.type, 'chat_turn'),
      sql`${agentJobs.status} in ('pending','running')`,
    ))
    .orderBy(desc(agentJobs.createdAt))
    .limit(1);
  return rows[0]?.id ?? null;
}
```

- [ ] **Step 4: Run, verify it passes.**

- [ ] **Step 5: Failing client seed test** — `useChatStream(initial, undefined, { durableChatTurns: true, initialActiveTurnId: 'turn-1' })`, `initial` ending on a `user` item, `useTurnStream` mocked. Assert after mount: `busy === true`; a trailing `{ kind:'assistant', text:'', turnId:'turn-1' }` placeholder appended; `useTurnStream` called with `'turn-1'`. Second case: `initial` already ends on an assistant item with `turnId:'turn-1'` → NO duplicate placeholder.

- [ ] **Step 6: Run, verify it fails.**

- [ ] **Step 7: Implement the seed** in `useChatStream.ts`:
- `opts` type gains `initialActiveTurnId?: string`; read it; `useState<string | null>(initialActiveTurnId ?? null)` for `activeTurnId`.
- One ref-guarded mount effect:
```ts
const rehydrated = useRef(false);
useEffect(() => {
  if (rehydrated.current || !initialActiveTurnId) return;
  rehydrated.current = true;
  liveTurnIds.current.add(initialActiveTurnId);
  setBusy(true);
  busyRef.current = true;
  setItems((prev) => {
    const last = prev[prev.length - 1];
    if (last && last.kind === 'assistant' && last.turnId === initialActiveTurnId) return prev;
    return [...prev, { kind: 'assistant', text: '', toolChips: [], turnId: initialActiveTurnId }];
  });
  // eslint-disable-next-line react-hooks/exhaustive-deps
}, []);
```
`activeTurnId` already initialized to the seed, so `useTurnStream` re-attaches on first render.

- [ ] **Step 8: Run, verify it passes.**

- [ ] **Step 9: Wire loader → ChatPanel → hook.** `chat/page.tsx`: `const activeChatTurnId = durableChatTurns ? await findActiveChatTurn(session.user.id) : null;` pass `initialActiveTurnId={activeChatTurnId ?? undefined}`. `ChatPanel`: add the prop + `useChatStream(initial, undefined, { durableChatTurns, initialActiveTurnId })`.

- [ ] **Step 10: `pnpm exec tsc --noEmit && pnpm test`** → PASS.

- [ ] **Step 11: Commit** — `chat: rehydrate in-flight chat turn on reopen (durable #3)`.

---

### Task 2: Comeback opener → background serialized `comeback_turn` (#5, server)

**Why:** Finishes spec phase 6 (line 489). The opener runs serialized behind the active turn (so its history already has the prior reply → no re-answer) and delivers as a background `source='proactive'` message.

**Files:** Modify `src/server/db/queries.ts` (`findActiveComebackJob`, `upsertAssistantTurnMessage` +`source`), `src/server/jobs/enqueue.ts`, `src/server/jobs/runner.ts`, `src/app/api/chat/reconcile/route.ts`, `src/ui/chat/chatClient.ts`. Create `src/server/jobs/handlers/comeback-turn.ts`. Tests: `tests/server/jobs/comeback-turn.test.ts`, `tests/server/api/chat-reconcile.test.ts`, `tests/server/jobs/runner-dispatch.test.ts`, `tests/integration/durable-comeback.itest.ts`.

- [ ] **Step 1: `upsertAssistantTurnMessage` gains `source` (failing test).** Extend its test (or add one) so passing `source: 'proactive'` inserts a `source='proactive'` row (still keyed/idempotent on `turn_id`); default stays `'chat'`.

- [ ] **Step 2: Implement** — add `source?: 'chat' | 'proactive'` to the args; set it in `.values({ … source: args.source ?? 'chat' })`. Leave the `onConflictDoUpdate` target/`targetWhere` unchanged (the index is `role='assistant' AND turn_id IS NOT NULL`, source-agnostic; the `set` keeps content+metadata, source unchanged on re-run).

- [ ] **Step 3: Failing handler test** — `tests/server/jobs/comeback-turn.test.ts`. Mock db/queries/loop/prompts. Assert `runComebackTurn(job, signal)`:
- goal switched/cleared (`getActiveGoal` returns a different/none id) → writes nothing.
- `listUnclosedDays` empty at run time → writes nothing (stale banner).
- unclosed exist → `runAgent` called with the opener prompt (resume flag selects `buildResumeOpenerPrompt` vs `buildComebackOpenerPrompt`), `invocationContext:'chat'`, `activeGoalId = payload.goalId`, `recentMessages` = full history (NO drop-newest).
- on `final` → `upsertAssistantTurnMessage` with `turnId = job.id`, **`source:'proactive'`**, `metadata.kind='comeback_opener'` (+form/citations/videos when present); the enriched `final` appended.
- empty/errored final (no text AND no form) → writes nothing.

- [ ] **Step 4: Run, verify it fails.**

- [ ] **Step 5: Implement `runComebackTurn`** — `src/server/jobs/handlers/comeback-turn.ts`. Model on the reconcile route (today's route.ts:41–116), durable primitives, `source='proactive'`:
```ts
import { db } from '@/server/db/client';
import { type agentJobs } from '@/server/db/schema';
import {
  appendJobEvent, getActiveGoal, listRecentChatMessages, listUnclosedDays,
  touchGoalActivity, upsertAssistantTurnMessage,
} from '@/server/db/queries';
import { runAgent } from '@/server/agent/loop';
import { toAgentRecentMessage } from '@/server/agent/sse';
import { buildComebackOpenerPrompt, buildResumeOpenerPrompt } from '@/server/jobs/prompts';
import { todayLocalIso } from '@/lib/format';
import type { ChatMessageMetadata, Citation, InlineFrameRef, InlineVideoRef, StructuredForm } from '@/server/agent/types';

type Job = typeof agentJobs.$inferSelect;
type ComebackPayload = { role: 'comeback_opener'; resume?: boolean; goalId: string };

// The comeback/resume opener as a durable, advisory-lock-SERIALIZED, BACKGROUND turn (spec §10
// phase 6). No user message / no user row: the coach speaks first, so we load the FULL recent
// history (no drop-newest) and pass the synthetic opener prompt as userMessage. Serialization
// (isSerializedType → comeback_turn) means this runs AFTER any active chat_turn commits its
// reply, so the history below already contains it and the opener cannot re-answer (the prod
// bug). Delivered as source='proactive' so the existing proactive poller surfaces it (like
// close_day's proactive_chat_message). Re-checks unclosed days at RUN time; writes nothing if
// the banner went stale. Idempotent reply via turn_id-keyed upsert.
export async function runComebackTurn(job: Job, signal?: AbortSignal): Promise<void> {
  const payload = job.payload as ComebackPayload;
  const goalId = payload.goalId;
  const active = await getActiveGoal(job.userId);
  if (!active || active.id !== goalId) return;

  const [unclosed, recentDesc] = await Promise.all([
    listUnclosedDays(goalId, todayLocalIso()),
    listRecentChatMessages(job.userId, goalId, 10),
  ]);
  if (unclosed.length === 0) return;

  const dates = [...new Set(unclosed.map((u) => u.plannedDate))];
  const prompt = payload.resume
    ? buildResumeOpenerPrompt({ goalName: active.name, unclosedDateCount: dates.length, earliestDate: dates[0]! })
    : buildComebackOpenerPrompt({ unclosedDateCount: dates.length, earliestDate: dates[0]! });
  const recentMessages = recentDesc.slice().reverse().map(toAgentRecentMessage);

  let finalText = '';
  let finalForm: StructuredForm | undefined;
  let finalCitations: Citation[] | undefined;
  let finalVideos: InlineVideoRef[] | undefined;
  let finalFrames: InlineFrameRef[] | undefined;
  let finalGoalId: string | null | undefined;

  for await (const event of runAgent({
    userId: job.userId, activeGoalId: goalId, userMessage: prompt, recentMessages,
    invocationContext: 'chat', jobId: job.id, signal,
  })) {
    if (event.type === 'final') {
      finalText = event.text; finalForm = event.form; finalCitations = event.citations;
      finalVideos = event.videos; finalFrames = event.frames; finalGoalId = event.goalId;
      continue;
    }
    await appendJobEvent(job.id, job.attempt, event.type, event as unknown as Record<string, unknown>);
  }
  if (!finalText.trim() && !finalForm) return;

  const metadata: ChatMessageMetadata = {
    kind: 'comeback_opener',
    ...(finalForm ? { form: finalForm } : {}),
    ...(finalCitations ? { citations: finalCitations } : {}),
    ...(finalVideos ? { videos: finalVideos } : {}),
    ...(finalFrames ? { frames: finalFrames } : {}),
  };
  await appendJobEvent(job.id, job.attempt, 'final', {
    type: 'final', text: finalText, ...metadata,
    ...(finalGoalId !== undefined ? { goalId: finalGoalId } : {}),
  });
  await upsertAssistantTurnMessage({
    turnId: job.id, userId: job.userId, goalId: finalGoalId ?? goalId,
    content: finalText, metadata, source: 'proactive',
  });
  await touchGoalActivity(goalId);
}
```
Confirm `ChatMessageMetadata` permits `kind?: 'comeback_opener'` (it's persisted today); add the optional field if untyped. Confirm `getActiveGoal` returns `name`.

- [ ] **Step 6: Run handler test, verify it passes.**

- [ ] **Step 7: `findActiveComebackJob` + `enqueueComebackTurn` (+ tests).**
```ts
// queries.ts — fork-prevention for the opener (no DB unique index; queues behind chat_turn/
// close_day via the advisory lock). n=1 check-then-insert race accepted (cf. findActiveCloseDayJob).
export async function findActiveComebackJob(userId: string): Promise<boolean> {
  const rows = await db.select({ id: agentJobs.id }).from(agentJobs)
    .where(and(eq(agentJobs.userId, userId), eq(agentJobs.type, 'comeback_turn'),
      sql`${agentJobs.status} in ('pending','running')`)).limit(1);
  return rows.length > 0;
}
```
```ts
// enqueue.ts
export async function enqueueComebackTurn(args: { userId: string; goalId: string; resume: boolean }): Promise<string> {
  return enqueueJob({ userId: args.userId, goalId: args.goalId, type: 'comeback_turn',
    payload: { role: 'comeback_opener', resume: args.resume, goalId: args.goalId } });
}
```

- [ ] **Step 8: Runner wiring (failing dispatch test, then implement).** `runner.ts`: `isSerializedType` adds `|| type === 'comeback_turn'`; `dispatchJob` adds a branch mirroring `chat_turn`:
```ts
} else if (job.type === 'comeback_turn') {
  await runComebackTurn(job, signal);
  await markJobDone(job.id, job.attempt);
}
```
Import `runComebackTurn`.

- [ ] **Step 9: Failing reconcile-route test** — `tests/server/api/chat-reconcile.test.ts`. Mock `@/server/flags` (`durableChatTurnsEnabled`), auth, queries, enqueue, notify. Assert POST `/api/chat/reconcile`:
- **flag ON**: no active goal / `unclosed===0` / `findActiveComebackJob===true` / the recent-messages duplicate-opener guard trips → `200 { skipped:true }`, NO enqueue. Otherwise → `enqueueComebackTurn` (resume honored), `notifyTurnEnqueued`, `200 { turnId }`.
- **flag OFF**: keeps the historical in-request SSE behavior — returns `text/event-stream`, does NOT call `enqueueComebackTurn`.
- unauth → 401; not-terms → 403 (both states).

- [ ] **Step 10: Branch the reconcile route on the flag.** Keep the auth/terms/body/`getActiveGoal` preamble. After it, branch on `durableChatTurnsEnabled()` (`@/server/flags`). **OFF branch = today's `streamAgentSse(... runAgent ...)` block byte-for-byte** (kill-switch fallback). **ON branch:**
```ts
const active = await getActiveGoal(userId);
if (!active) return Response.json({ skipped: true }, { status: 200 });
const [unclosed, rows, comebackActive] = await Promise.all([
  listUnclosedDays(active.id, todayLocalIso()),
  listRecentChatMessages(userId, active.id),
  findActiveComebackJob(userId),
]);
if (unclosed.length === 0 || comebackActive) return Response.json({ skipped: true }, { status: 200 });
for (const m of rows) { // preserve today's don't-stack-a-second-opener guard (route.ts:53-56)
  if (m.role === 'user') break;
  if ((m.metadata as { kind?: string } | null)?.kind === 'comeback_opener')
    return Response.json({ skipped: true }, { status: 200 });
}
const turnId = await enqueueComebackTurn({ userId, goalId: active.id, resume });
void notifyTurnEnqueued();
return Response.json({ turnId }, { status: 200 });
```
Retain the OFF-branch imports; add `durableChatTurnsEnabled`, `findActiveComebackJob`, `enqueueComebackTurn`, `notifyTurnEnqueued`.

- [ ] **Step 11: `ackReconcile` client helper.** `chatClient.ts`: keep `streamReconcile`; add:
```ts
export async function ackReconcile(resume: boolean): Promise<{ turnId: string } | { skipped: true }> {
  const resp = await fetch('/api/chat/reconcile', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ resume }) });
  if (!resp.ok) return { skipped: true };
  return (await resp.json()) as { turnId: string } | { skipped: true };
}
```
(Client `runReconcile` flag-branch lands in Task 3 with the rest of the client delivery wiring.)

- [ ] **Step 12: Run all Task-2 unit tests + `tsc`.**

- [ ] **Step 13: Integration test (real Postgres)** — `tests/integration/durable-comeback.itest.ts` (Testcontainers, like `durable-recovery.itest.ts`). Assert:
1. **Serialization:** with an active `chat_turn` holding the per-user exec lock, a claimed `comeback_turn` for the same user requeues (never runs concurrently); driving `processOneJob` twice runs them one at a time.
2. **History ordering:** after the `chat_turn` commits its assistant reply (turn_id), the `comeback_turn`'s `listRecentChatMessages` read includes that reply — the anti-re-answer guarantee.
3. **Delivery shape:** `runComebackTurn` writes exactly one `source='proactive'`, `role='assistant'`, `metadata.kind='comeback_opener'` row with `turn_id = job.id`.
4. **Idempotency:** running `runComebackTurn` twice for the same job id → exactly ONE row (turn_id upsert).
5. **Fork-prevention:** `findActiveComebackJob` is true while one is pending/running, false after terminal.

- [ ] **Step 14: `pnpm test:integration`** → PASS (needs Docker).

- [ ] **Step 15: Commit** — `agent: comeback opener becomes a durable serialized background comeback_turn (spec phase 6, #5)`.

---

### Task 3: Background-opener delivery + running-jobs data (#5 client)

**Why:** Make the background opener actually appear (its form included) and give the bottom strip / queue the data they need. The opener delivers through the proactive poller — but today that path drops `form`, and `working` (the poller's fire edge) doesn't include `comeback_turn`.

**Files:** `src/app/api/jobs/running/route.ts`, `src/ui/jobs/useRunningJobs.ts`, `src/ui/chat/useChatStream.ts` (`runReconcile` branch, `ProactiveMessage`+`flushProactive`), `src/ui/chat/ChatPanel.tsx` (`working`, `fetchNewProactive` form-forward, run-reconcile trigger). Tests: `tests/server/api/jobs-running.test.ts`, `tests/ui/chat/useChatStream.proactiveForm.test.tsx`, `tests/ui/chat/ChatPanel.reconcile.test.tsx`.

- [ ] **Step 1: Running route +`status` +`comeback_turn` (failing test, then implement).** `route.ts`: add `'comeback_turn'` to `COACH_JOB_TYPES`; add `status: agentJobs.status` to select + mapped object. Test asserts both.

- [ ] **Step 2: `RunningJob.status`.** `useRunningJobs.ts`: `RunningJob = { id; type; date: string | null; status: 'pending'|'running' }`; include `status` in `sameJobs` + parse.

- [ ] **Step 3: Proactive delivery carries `form` (failing test).** `tests/ui/chat/useChatStream.proactiveForm.test.tsx`: `appendProactive([{ content, createdAt, form }])` while not busy → the flushed assistant item carries `form` (renders a `StructuredForm`).

- [ ] **Step 4: Implement form plumbing.** `useChatStream.ts`: `ProactiveMessage` gains `form?: StructuredForm; citations?: Citation[]; videos?: InlineVideoRef[]`. `flushProactive` maps them onto the item (`...(m.form ? { form: m.form } : {})`, etc.). `ChatPanel.tsx` `fetchNewProactive`: extract `form`/`citations`/`videos` off `m.metadata` (the poller already returns full `metadata`) alongside the existing `cta`/`turnId`.

- [ ] **Step 5: `runReconcile` flag-branch + `working` (failing test).** `tests/ui/chat/ChatPanel.reconcile.test.tsx`: flag ON, `ackReconcile` mocked `{ turnId }` → `runReconcile()` fires the POST and does NOT append a placeholder bubble or set `activeTurnId` (background; delivery is via the poller). A `{ skipped:true }` is a no-op. Also assert `working` becomes true when a `comeback_turn` is in `runningJobs`.

- [ ] **Step 6: Implement.** `useChatStream.ts`: extract today's `runReconcile` body into `runReconcileInRequest` (unchanged; the OFF path). New:
```ts
async function runReconcile(resume = false) {
  if (busyRef.current) return;
  if (!durableChatTurns) return runReconcileInRequest(resume);
  // Background opener: fire-and-forget the ack. The running-jobs poll lights the bottom strip,
  // and the proactive poller delivers the opener message (with its form) on completion. No
  // in-bubble placeholder / tail — this is a background turn (spec §10), not a live-tailed one.
  await ackReconcile(resume).catch(() => {});
}
```
`ChatPanel.tsx`: `const working = runningJobs.some((j) => j.type === 'close_day' || j.type === 'comeback_turn');` (so the proactive-delivery edge fires when the opener finishes). Update the comment at lines 59–62. Optionally, after `runReconcile` resolves, force an immediate running-jobs refetch so the strip lights without waiting a poll (only if the hook exposes a refetch; otherwise accept ≤1 poll of latency — still a vast improvement over no indicator).

- [ ] **Step 7: `pnpm test && pnpm exec tsc --noEmit`.**

- [ ] **Step 8: Verify the trainer mock still drives the opener** (providers/mock.ts `comeback_opener` branch keys off the unchanged prompt wording). Keep `gemini-mock.ts` in sync if touched.

- [ ] **Step 9: Commit** — `chat: deliver comeback opener as a background proactive turn; carry forms through proactive poll (#5)`.

---

### Task 4: Background-activity bottom strip + neutral labels (#1, #4)

**Why:** The bottom strip is the background-activity indicator (NOT a duplicate of the in-bubble card). It shows what background work is running, with a neutral label. The live chat turn is shown ONLY in-bubble.

**Files:** Create `src/ui/jobs/jobLabels.ts`; modify `messages/pl.json`, `src/ui/chat/ChatPanel.tsx`, `src/ui/chat/ChatThread.tsx`, `src/ui/chat/Message.tsx`. Tests: `tests/ui/jobs/jobLabels.test.ts`, `tests/ui/chat/ChatPanel.indicator.test.tsx`.

- [ ] **Step 1: `jobLabel` (failing test).** Neutral mappings via the passed `t`:
- `close_day` + `date` → e.g. "zamyka dzień 25.06" (and a no-date fallback);
- `comeback_turn` → "uzupełnia zaległe dni" (NEUTRAL — no "przerwa"/"powrót");
- `chat_turn` → the chat-reply phrase (used by the in-bubble card).
Use the repo's short-date formatter (`@/lib/format`, the `DD.MM` helper `plan`/`today` use).

- [ ] **Step 2: pl.json strings.** `Chat`: `workingCloseDay` ("Trener zamyka dzień {date}…"), `workingCloseDayNoDate`, `workingComeback` ("Trener uzupełnia zaległe dni…"), `workingChat` ("Trener pisze odpowiedź…"), `queueHeading` ("W kolejce:"), `queueCloseDay` ("zamknięcie dnia {date}"), `queueComeback` ("uzupełnienie zaległych dni"). Keep existing `trainerWorking` as the in-bubble default fallback.

- [ ] **Step 3: Implement `jobLabels.ts`** (pure; `jobLabel(job, t)`). Run Step-1 test → PASS.

- [ ] **Step 4: Bottom-strip indicator test** — `tests/ui/chat/ChatPanel.indicator.test.tsx`:
- Case A: a `running` `close_day` → bottom strip shows its `workingCloseDay` label; exactly ONE working surface at the bottom.
- Case B: a `running` `chat_turn` (no background job), in-bubble card present (seed via `initialActiveTurnId`) → the BOTTOM strip is NOT rendered (chat turn is in-bubble only).
- Case C: a `running` `comeback_turn` → bottom strip shows the neutral `workingComeback` label.

- [ ] **Step 5: Implement.** `ChatPanel.tsx`: replace the bottom strip (today's `{(working || chatTurnRunning) && …trainerWorking}`) with a background-activity strip driven by the running **background** jobs (`close_day` + `comeback_turn`), each rendered via `jobLabel`. chat_turn is NOT shown here. (`composerLocked = busy || chatTurnRunning` stays unchanged.) For the in-bubble card label (#4): compute the active chat turn's label and pass `workingLabel` to `ChatThread` → `Message`; the working card renders `workingLabel ?? t('trainerWorking')`. `ChatThread.tsx`/`Message.tsx`: thread the `workingLabel?: string` prop; `Message` (~line 181-194) uses it.

- [ ] **Step 6: `pnpm test && pnpm exec tsc --noEmit`.**

- [ ] **Step 7: Commit** — `chat: background-activity strip with neutral per-job labels; chat turn in-bubble only (#1, #4)`.

---

### Task 5: Queue visibility (#2)

**Files:** `src/ui/chat/ChatPanel.tsx`. Test: `tests/ui/chat/ChatPanel.queue.test.tsx`.

- [ ] **Step 1: Failing test** — running jobs: one `running` `close_day` + two `pending` (`close_day` other date, `comeback_turn`). Assert a "W kolejce:" list renders the two PENDING jobs' neutral labels and does NOT include the running one (it's in the strip from Task 4).

- [ ] **Step 2: Implement.** In `ChatPanel.tsx`, above the composer: `const queued = runningJobs.filter((j) => j.status === 'pending');` render, when non-empty, `t('queueHeading')` + a `<ul>` of `jobLabel(j, t)`. A job appears in exactly one place: running → strip (Task 4); pending → queue here.

- [ ] **Step 3: `pnpm test`.**

- [ ] **Step 4: Commit** — `chat: show queued background jobs ("w kolejce") (#2)`.

---

### Task 6: e2e coverage

**Files:** `e2e/walkthrough.spec.ts`.

- [ ] **Step 1: Reopen-shows-working (chat turn).** Drive a durable chat turn (mock LLM, slow enough), `page.reload()` mid-turn; assert the in-bubble working card is visible immediately after reload (not a bare user message); then the reply lands.
- [ ] **Step 2: Background opener, single, with form.** Seed unclosed-days state via the existing dev/seed route (per the `e2e-gemini-mock-staleness` memory — seed via a dev route, don't depend on a freshly-added mock branch under `next dev`). Trigger `?reconcile=1`; assert the bottom strip shows the neutral background label while it runs, then exactly ONE opener message (with its form) is delivered, and the composer is usable. If feasible, assert triggering reconcile while a chat turn is mid-flight yields no concurrent second opener (ack skipped / queued).
- [ ] **Step 3: `pnpm test:e2e`** (rerun once on cold-compile flake per CLAUDE.md).
- [ ] **Step 4: Commit** — `test: e2e for reopen-working + background comeback opener (no duplicate)`.

---

## Final verification (controller, after all tasks)

- `pnpm exec tsc --noEmit`; `pnpm test`; `pnpm test:integration`; `pnpm test:e2e` — all green.
- Whole-branch code review (most-capable model) over the diff vs the merge base; then `/code-review` per the user's global instructions. Fix Critical/Major before done.
- Update the durable-turns spec status (phase 6 done; record the Md6 resolution) and the `durable-turns-status` memory.
- **Deploy is code-only (no migration).** No `pnpm deploy` without explicit timing confirmation (live prod users; `deploy-timing-caution`). Rollback stays the `DURABLE_CHAT_TURNS` flag — the reconcile route + client branch on it, so OFF fully restores the historical in-request opener.

## Decisions baked in (from user feedback 2026-06-28)

1. **Opener is a BACKGROUND turn**, not live-tailed: bottom-strip progress + proactive-poller delivery (spec §10 `liveTailed=false`). Matches the user's "it happened in background" and reuses close_day's proven delivery.
2. **Bottom strip = background-activity indicator** (close_day + comeback_turn) with a per-job label + a queue — not removed, not the chat turn. The chat turn shows only in-bubble. That removes the duplicate without hiding background work.
3. **Neutral labels:** overdue days ≠ a break (could be a forgotten log). Use "zaległe dni"/"uzupełnia"/"zamyka dzień", never "przerwa"/"powrót".
4. **Md6 resolved toward queue-behind** for background turns; chat-vs-chat rejects; chat-vs-close_day keeps today's reject.
5. **Kill switch stays a complete rollback:** reconcile route + client branch on `DURABLE_CHAT_TURNS`.
