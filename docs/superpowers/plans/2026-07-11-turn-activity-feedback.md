# Turn Activity Feedback Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make long trainer turns (1–2 min+) feel alive: an honest activity pulse driven by real provider token flow, phase labels, escalating "this can take a while" copy, plus three small polish fixes (active tool-chip spinner, send-button busy state, `watch_clip` label).

**Architecture:** A new `tool_delta` provider stream event exposes tool-arg token flow; the agent loop maps provider deltas to a throttled `activity` AgentEvent (≤1 per 2.5s, phase `thinking|writing`); the legacy SSE path forwards it, the durable path stores it in-place on `agent_jobs` (`activity_at`, `activity_phase`) and the turn stream re-emits it as a non-resumable control frame; the client stamps it on the live bubble and the working card renders phase labels + an "alive" dot animation + time-based escalating hints.

**Tech Stack:** Next.js 16 / React 19, Drizzle + Postgres (migration), Vitest 4 + Testing Library (all mocked — no real DB/LLM in tests).

**Spec:** `docs/superpowers/specs/2026-07-11-turn-activity-feedback-design.md`

## Global Constraints

- No real LLM or DB in unit tests — mock at module boundaries (`vi.mock('@/server/db/client', ...)` etc.).
- Polish user-visible strings live ONLY in `messages/pl.json`; English meta (event names, code identifiers).
- No emoji in code or commits. Commits: imperative, scoped prefix, end with `Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>`.
- Imports via `@/...`. TypeScript strict + `noUncheckedIndexedAccess` (guard indexed access).
- `activity` handling is best-effort everywhere: it must never fail a turn, never become a terminal event, never advance the durable resume cursor.
- Comment style: comments only where the *why* isn't obvious; match surrounding density.
- Run `pnpm test <file>` (vitest) for focused runs; `pnpm exec tsc --noEmit` must stay clean after each task.

---

### Task 1: Provider contract — `tool_delta` stream event

**Files:**
- Modify: `src/server/llm/provider.ts` (~line 44, `LlmStreamEvent`)
- Modify: `src/server/llm/providers/openrouter.ts` (~lines 160–168, `delta.tool_calls` branch)
- Modify: `src/server/llm/providers/xai.ts` (~lines 70–152, stream switch)
- Modify: `src/server/llm/providers/mock.ts` (~lines 430–474, `streamTurn`)
- Test: `tests/server/llm/openrouter.test.ts` (extend existing), `tests/server/llm/xai.test.ts` (extend existing), `tests/server/llm/mock-provider.test.ts` (extend existing — find exact names with `ls tests/server/llm/`; if a file doesn't exist, add cases to the closest existing provider test file rather than creating parallel structures)

**Interfaces:**
- Produces: `LlmStreamEvent` union gains `| { type: 'tool_delta'; name?: string }`. Emitted per tool-call-argument fragment; `name` is the resolved tool name when known. Task 2 consumes it in the loop.

- [ ] **Step 1: Write failing tests**

OpenRouter (in the existing openrouter test file, alongside its existing fake-stream helpers — reuse the file's existing pattern for faking the OpenAI SDK stream):

```ts
it('yields tool_delta with the resolved name for each tool-call fragment', async () => {
  // fake stream: two chunks for one tool call — first carries the name, second only args
  const chunks = [
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'send_user_message', arguments: '{"te' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'xt":"hej"}' } }] } }] },
  ];
  const events = await collect(streamTurnWith(chunks)); // use the file's existing collect/setup helper
  const deltas = events.filter((e) => e.type === 'tool_delta');
  expect(deltas).toEqual([
    { type: 'tool_delta', name: 'send_user_message' },
    { type: 'tool_delta', name: 'send_user_message' }, // name resolved from the accumulated entry
  ]);
});
```

Mock provider:

```ts
it('emits tool_delta for planned tool calls', async () => {
  // drive a branch that returns tool calls, e.g. user text 'hej' → send_user_message
  const events = await collectStream('hej');
  expect(events.some((e) => e.type === 'tool_delta' && e.name === 'send_user_message')).toBe(true);
});
```

xAI (in the existing xai test file, using its fake Responses-API stream helper):

```ts
it('yields tool_delta on function_call_arguments deltas, named via output_item.added', async () => {
  const events = await collectWith([
    { type: 'response.output_item.added', item: { id: 'fc_1', type: 'function_call', name: 'set_plan_day' } },
    { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"da' },
    { type: 'response.completed', response: { output: [], usage: {} } },
  ]);
  expect(events).toContainEqual({ type: 'tool_delta', name: 'set_plan_day' });
});
```

- [ ] **Step 2: Run tests, verify they fail**

Run: `pnpm test tests/server/llm/ 2>&1 | tail -20` — the new cases FAIL (no `tool_delta` emitted).

- [ ] **Step 3: Implement**

`provider.ts` — extend the union (keep the comment style of neighbors):

```ts
export type LlmStreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string } // currently dropped by the loop
  // Tool-call ARGUMENT tokens are flowing (the final reply is send_user_message args, so
  // this is the only signal during the longest phase of a turn). No content — pure liveness.
  | { type: 'tool_delta'; name?: string }
  | { type: 'citation'; uri: string; title?: string }
  | { type: 'usage'; inTokens: number; outTokens: number; cachedInTokens: number; costUsd?: number }
  | { type: 'turn'; assistant: LlmAssistantMessage }; // FINAL event
```

`openrouter.ts` — inside the `delta.tool_calls` loop (after `calls.set(tc.index, entry)`):

```ts
if (delta.tool_calls) {
  for (const tc of delta.tool_calls) {
    const entry = calls.get(tc.index) ?? { id: '', name: '', args: '' };
    if (tc.id) entry.id = tc.id;
    if (tc.function?.name) entry.name = tc.function.name;
    if (tc.function?.arguments) entry.args += tc.function.arguments;
    calls.set(tc.index, entry);
    yield { type: 'tool_delta', ...(entry.name ? { name: entry.name } : {}) };
  }
}
```

`xai.ts` — extend `StreamEvent` with the two fields the new cases read, track `item_id → name`:

```ts
type StreamEvent = {
  type?: string;
  delta?: string;
  item_id?: string;
  item?: { id?: string; type?: string; name?: string };
  response?: { /* unchanged */ };
};
```

In `streamTurn`, before the `for await`: `const fnNames = new Map<string, string>();` and add two cases to the switch:

```ts
case 'response.output_item.added':
  if (ev.item?.type === 'function_call' && ev.item.id && ev.item.name) fnNames.set(ev.item.id, ev.item.name);
  break;
case 'response.function_call_arguments.delta': {
  const name = ev.item_id ? fnNames.get(ev.item_id) : undefined;
  yield { type: 'tool_delta', ...(name ? { name } : {}) };
  break;
}
```

`mock.ts` — in `streamTurn`, after the citations loop and before the `usage` yield, emit one `tool_delta` per planned tool call (so mock-driven e2e exercises the pipeline):

```ts
for (const tc of plan.toolCalls) {
  if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
  yield { type: 'tool_delta', name: tc.name };
}
```

Do NOT touch `src/server/llm/gemini-mock.ts` or the gemini provider — Gemini streams function calls whole (no arg fragments); text/thinking deltas already flow there. Add no dead code.

- [ ] **Step 4: Run tests + typecheck**

Run: `pnpm test tests/server/llm/ 2>&1 | tail -5` → PASS. `pnpm exec tsc --noEmit` → clean. (The loop ignores unknown event types today — its `for await` uses `if/else if`, so `tool_delta` falls through harmlessly until Task 2.)

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "llm: emit tool_delta stream events for tool-arg token flow"
```

---

### Task 2: Loop — throttled `activity` AgentEvent

**Files:**
- Modify: `src/server/agent/types.ts` (~line 23, `AgentEvent`)
- Modify: `src/server/agent/loop.ts` (~lines 327–347 provider-stream loop; throttle state near the top of the generator body, before the iteration loop)
- Test: `tests/server/agent/loop.test.ts` (extend — this file is the canonical mock-everything pattern)

**Interfaces:**
- Consumes: `LlmStreamEvent` `tool_delta` (Task 1).
- Produces: `AgentEvent` union gains `| { type: 'activity'; phase: 'thinking' | 'writing' }`. Yielded at most once per 2500ms across the whole turn. Tasks 3–4 route it; Task 5 renders it. **Exported constant** `ACTIVITY_THROTTLE_MS = 2500` from `loop.ts`.

- [ ] **Step 1: Write failing tests**

In `tests/server/agent/loop.test.ts`, following the file's existing provider-mock pattern (it mocks the registry/provider and drives `runAgent`), add:

```ts
it('yields throttled activity events mapped from provider deltas', async () => {
  vi.useFakeTimers();
  // provider fake: thinking deltas, then send_user_message arg deltas, then the turn event
  // with a terminal send_user_message call (reuse the file's helper for building that).
  // Arrange the fake stream to advance fake time between deltas:
  //   t=0     thinking delta          -> activity {phase:'thinking'} (first is emitted immediately)
  //   t=1000  thinking delta          -> suppressed (within 2500ms)
  //   t=3000  tool_delta send_user_message -> activity {phase:'writing'}
  //   t=4000  tool_delta send_user_message -> suppressed
  const events = await collectRun(/* ... */);
  const activity = events.filter((e) => e.type === 'activity');
  expect(activity).toEqual([
    { type: 'activity', phase: 'thinking' },
    { type: 'activity', phase: 'writing' },
  ]);
  vi.useRealTimers();
});

it('maps non-send tool_delta and text deltas to the right phases', async () => {
  // tool_delta {name:'set_plan_day'} -> phase 'thinking'; text delta -> phase 'writing'
});
```

(If driving fake time inside an async-generator provider fake is awkward with `vi.useFakeTimers`, inject time instead: see Step 3's `now()` seam — the test then passes a stubbed clock via `vi.spyOn(Date, 'now')`.)

- [ ] **Step 2: Run tests, verify they fail**

Run: `pnpm test tests/server/agent/loop.test.ts 2>&1 | tail -20` → FAIL (no activity events).

- [ ] **Step 3: Implement**

`types.ts` — add to `AgentEvent` (before `error`):

```ts
  // Honest liveness pulse: provider tokens are flowing right now. Throttled by the loop
  // (ACTIVITY_THROTTLE_MS); never terminal, never persisted to the durable event log.
  | { type: 'activity'; phase: 'thinking' | 'writing' }
```

`loop.ts` — near the other module constants: `export const ACTIVITY_THROTTLE_MS = 2500;`

Inside `runAgent`, before the iteration loop: `let lastActivityAt = 0;`

In the provider-stream `for await` (extend the existing `if/else if` chain — text mapping goes inside the existing `'text'` branch, keep the fallback accumulation intact):

```ts
let phase: 'thinking' | 'writing' | null = null;
if (ev.type === 'text') {
  collectedText += ev.delta;           // existing line
  phase = 'writing';
} else if (ev.type === 'thinking') {
  phase = 'thinking';
} else if (ev.type === 'tool_delta') {
  phase = ev.name === 'send_user_message' ? 'writing' : 'thinking';
} else if (ev.type === 'citation') { /* existing */ }
// ... existing branches unchanged
if (phase && Date.now() - lastActivityAt >= ACTIVITY_THROTTLE_MS) {
  lastActivityAt = Date.now();
  yield { type: 'activity', phase };
}
```

Note: the first pulse fires immediately (`lastActivityAt = 0`), which is intended — the card comes alive as soon as the first token flows. Restructure minimally: keep the existing branch bodies verbatim; only add phase assignment + the trailing throttle check inside the loop body.

- [ ] **Step 4: Run tests + full agent suite + typecheck**

Run: `pnpm test tests/server/agent/ 2>&1 | tail -5` → PASS. `pnpm exec tsc --noEmit` — this will surface every `AgentEvent` consumer with an exhaustive switch; fix ONLY by ignoring/dropping `activity` where it lands (routes/handlers get real routing in Tasks 3–4; a temporary explicit no-op branch with a `// routed in <task>` comment is acceptable if needed to keep tsc green, but prefer doing Tasks 3–4 promptly).

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "agent: yield throttled activity events from provider token flow"
```

---

### Task 3: Durable transport — in-place activity on `agent_jobs` + control frames

**Files:**
- Modify: `src/server/db/schema.ts` (`agentJobs` table, after `attempt`)
- Create: `drizzle/00XX_*.sql` via `pnpm db:generate` (inspect the SQL — it must be exactly two nullable ADD COLUMNs on `agent_jobs`)
- Modify: `src/server/db/queries.ts` (new `updateJobActivity` near `appendJobEvent`)
- Modify: `src/server/jobs/handlers/chat-turn.ts` (~line 266 event loop)
- Modify: any other `runAgent` consumers that persist events (`close_day` / comeback handlers — find with `grep -rn "for await" src/server/jobs/ src/app/api/ | grep -i agent` and `grep -rln "runAgent" src/`): they must skip `activity` (do NOT `appendJobEvent` it). Background jobs (`close_day`, `comeback_turn`) may also call `updateJobActivity` — it's harmless and keeps future options open — but the minimal required change is: never append `activity` to `agent_job_events`.
- Modify: `src/server/jobs/turn-stream.ts` (open + poll loop)
- Test: `tests/server/jobs/turn-stream.test.ts` (extend), `tests/server/jobs/chat-turn.test.ts` or equivalent handler test (extend; locate with `ls tests/server/jobs/`)

**Interfaces:**
- Consumes: `AgentEvent` `activity` (Task 2).
- Produces:
  - Schema: `agentJobs.activityAt` (`timestamp('activity_at', { withTimezone: true })`, nullable), `agentJobs.activityPhase` (`text('activity_phase')`, nullable).
  - `updateJobActivity(jobId: string, phase: 'thinking' | 'writing'): Promise<void>` — single in-place UPDATE, never throws to the caller path that matters (callers `.catch()` it).
  - Turn-stream **control frame** (no `id:` line): `data: {"type":"activity","payload":{"phase":"thinking","at":"<iso>"}}`. Task 5 parses it client-side.
  - Exported constant `ACTIVITY_FRESH_MS = 10_000` in `turn-stream.ts` (stream-open freshness window).

- [ ] **Step 1: Schema + migration**

In `schema.ts`, add to `agentJobs` after `attempt`:

```ts
    // Liveness pulse for the in-flight turn (working-card activity). Updated IN PLACE by the
    // runner (never appended to agent_job_events — no log bloat, no stale replay).
    activityAt: timestamp('activity_at', { withTimezone: true }),
    activityPhase: text('activity_phase'), // 'thinking' | 'writing'
```

Run: `pnpm db:generate` → inspect the new `drizzle/00XX_*.sql`: exactly `ALTER TABLE "agent_jobs" ADD COLUMN "activity_at" timestamp with time zone;` + the `activity_phase text` one. Commit nothing yet.

- [ ] **Step 2: Write failing tests**

Turn-stream (extend `tests/server/jobs/turn-stream.test.ts`, which already fakes the db module and drives `streamTurnEvents` with fake timers — follow its existing read-frames helper):

```ts
it('emits an activity control frame when activity_at changes, and none when unchanged', async () => {
  // poll 1: job row has activityAt=T1, phase 'thinking' -> expect ONE control frame
  //   data: {"type":"activity","payload":{"phase":"thinking","at":"<T1 iso>"}} with NO id: line
  // poll 2: same activityAt -> no new activity frame
  // poll 3: activityAt=T2, phase 'writing' -> one more frame
});

it('emits an activity frame at stream open when the row activity is fresh (<10s)', async () => {
  // opening row: activityAt = now-2s -> hello, replay, then one activity frame
});

it('does not emit at open when activity is stale (>=10s)', async () => {});
```

Chat-turn handler (extend the handler test):

```ts
it('routes activity events to updateJobActivity and never appends them to the event log', async () => {
  // loop mock yields: activity{thinking}, tool_use, tool_result, final
  // assert updateJobActivity called with (job.id, 'thinking');
  // assert appendJobEvent was NEVER called with event type 'activity'
});
```

Run: `pnpm test tests/server/jobs/ 2>&1 | tail -20` → new cases FAIL.

- [ ] **Step 3: Implement**

`queries.ts` (near `appendJobEvent`):

```ts
export async function updateJobActivity(jobId: string, phase: 'thinking' | 'writing'): Promise<void> {
  await db
    .update(agentJobs)
    .set({ activityAt: new Date(), activityPhase: phase })
    .where(eq(agentJobs.id, jobId));
}
```

`chat-turn.ts` — at the top of the event `for await` (before the `final` branch):

```ts
if (event.type === 'activity') {
  // Best-effort in-place pulse — never the durable log, never fails the turn.
  await updateJobActivity(job.id, event.phase).catch((err) =>
    log.warn({ err, jobId: job.id }, 'chat turn: activity update failed'),
  );
  continue;
}
```

(Match the file's actual logger import/name; if the handler has no logger, use the project `log` from `@/server/log` — check neighboring code first.)

Other `runAgent` consumers that append events (close_day/comeback handlers): add the same guard but with plain `continue` (skip; no `updateJobActivity` required). The legacy chat route is Task 4.

`turn-stream.ts` — add `export const ACTIVITY_FRESH_MS = 10_000;`. Inside `start(controller)`:

After the `hello` + replay (before the terminal-status early return), using the already-loaded `opening` row:

```ts
let lastActivityIso =
  opening?.activityAt instanceof Date ? opening.activityAt.toISOString() : null;
const activityFrame = (phase: unknown, atIso: string) =>
  enqueue(encodeControlFrame('activity', { phase: typeof phase === 'string' ? phase : 'thinking', at: atIso }));
if (
  lastActivityIso &&
  Date.now() - Date.parse(lastActivityIso) < ACTIVITY_FRESH_MS &&
  status !== 'done' && status !== 'failed'
) {
  activityFrame(opening?.activityPhase, lastActivityIso);
}
```

In the poll `setInterval`, after the `reset` check and before the events tail:

```ts
const freshIso = fresh?.activityAt instanceof Date ? fresh.activityAt.toISOString() : null;
if (freshIso && freshIso !== lastActivityIso) {
  lastActivityIso = freshIso;
  activityFrame(fresh?.activityPhase, freshIso);
}
```

Timestamp precision note (project gotcha — µs-vs-ms bugs): compare the ISO strings, not epoch millis, exactly as written above, so a µs-truncated round-trip can't oscillate.

- [ ] **Step 4: Run tests + typecheck**

`pnpm test tests/server/jobs/ 2>&1 | tail -5` → PASS. `pnpm exec tsc --noEmit` → clean. Also run the FULL suite once here (`pnpm test 2>&1 | tail -10`) — schema changes ripple into fixture types in unrelated tests.

- [ ] **Step 5: Commit**

```bash
git add -A && git commit -m "jobs: in-place turn activity pulse + turn-stream activity control frames"
```

---

### Task 4: Legacy SSE path — forward `activity`

**Files:**
- Modify: `src/app/api/chat/route.ts` (the `streamAgentSse` body around line 316 — the OFF-path event loop; also the reconcile in-request path in `src/app/api/chat/reconcile/route.ts` if it has its own event switch)
- Test: extend the chat route test (`ls tests/app/api/chat/` or `grep -rln "streamAgentSse" tests/`)

**Interfaces:**
- Consumes: `AgentEvent` `activity`.
- Produces: OFF-path SSE frame `data: {"type":"activity","phase":"thinking"}` (the raw AgentEvent, exactly how other events are forwarded via `send`).

- [ ] **Step 1: Write failing test**

In the route test (which drives the OFF path with the mocked loop), make the loop mock yield an `activity` event between tool events and assert the SSE body contains `{"type":"activity","phase":"thinking"}` as its own `data:` block, before the `final` block.

Run: focused test → FAIL only if the route's event loop filters/switches on event types and drops it; if the route already forwards every non-`final` event via `send(event)` untouched, the test may pass immediately — that's acceptable, keep the test as a regression guard and skip Step 2's "verify fail".

- [ ] **Step 2: Implement (if needed)**

Ensure the OFF-path loop forwards `activity` through `send(event)` like `tool_use`/`tool_result` (no persistence, no hold-back). Same check for the reconcile route's in-request path. Do not add `activity` to anything that persists chat messages.

- [ ] **Step 3: Run tests + typecheck**

Focused route tests PASS; `pnpm exec tsc --noEmit` clean. If Task 2 left temporary no-op branches here, remove them now.

- [ ] **Step 4: Commit**

```bash
git add -A && git commit -m "chat: forward activity events on the in-request SSE path"
```

---

### Task 5: Client — activity state through both transports

**Files:**
- Modify: `src/ui/chat/chatClient.ts` (`ServerEvent`, `ChatItem` assistant variant, `applyEvent`)
- Modify: `src/ui/turns/turnStream.ts` (`consumeTurnConnection`, `runResumableTurnStream` — activity control frames)
- Modify: `src/ui/turns/useTurnStream.ts` (thread the new callback; read the file first)
- Modify: `src/ui/chat/useChatStream.ts` (wire `onActivity` → `applyToBubble`)
- Test: `tests/ui/chat/chatClient.test.ts` (extend), `tests/ui/turns/turnStream.test.ts` (extend) — locate exact paths with `ls tests/ui/`

**Interfaces:**
- Consumes: OFF-path SSE `{"type":"activity","phase":...}` (Task 4) and durable control frame `{"type":"activity","payload":{phase,at}}` (Task 3).
- Produces:
  - `ServerEvent` gains `| { type: 'activity'; phase: 'thinking' | 'writing' }`.
  - Assistant `ChatItem` gains `activity?: { phase: 'thinking' | 'writing'; at: string }` — `at` is stamped at **client receipt** (`new Date().toISOString()`), deliberately ignoring the server `at` (clock-skew-proof freshness). Cleared by `final` and by `error`.
  - `consumeTurnConnection` + `runResumableTurnStream` deps gain optional `onActivity?: (phase: 'thinking' | 'writing') => void`; `useTurnStream` threads it. Task 6 renders `item.activity`.

- [ ] **Step 1: Write failing tests**

chatClient:

```ts
it('stamps activity on the live bubble and clears it on final', () => {
  let items: ChatItem[] = [
    { kind: 'user', text: 'hej' },
    { kind: 'assistant', text: '', toolChips: [] },
  ];
  items = applyEvent(items, { type: 'activity', phase: 'thinking' });
  const live = items[1] as Extract<ChatItem, { kind: 'assistant' }>;
  expect(live.activity?.phase).toBe('thinking');
  expect(typeof live.activity?.at).toBe('string');
  items = applyEvent(items, { type: 'final', text: 'done' });
  expect((items[1] as Extract<ChatItem, { kind: 'assistant' }>).activity).toBeUndefined();
});
```

turnStream (extend with the file's existing fake-Response SSE helpers):

```ts
it('fires onActivity for activity control frames with a valid phase', async () => {
  // body: hello frame, then `data: {"type":"activity","payload":{"phase":"writing","at":"..."}}`
  // assert onActivity('writing') was called; an unknown/missing phase is dropped (no call);
  // assert the frame did NOT advance highWater and is not treated as terminal.
});
```

Run focused tests → FAIL.

- [ ] **Step 2: Implement**

`chatClient.ts`:

- `ServerEvent` union: add `| { type: 'activity'; phase: 'thinking' | 'writing' }`.
- Assistant `ChatItem`: add
  ```ts
  // Live turn pulse (working card): provider tokens are flowing. `at` is CLIENT receipt time
  // (clock-skew-proof); cleared on final/error. Never present on history rows.
  activity?: { phase: 'thinking' | 'writing'; at: string };
  ```
- `applyEvent` switch:
  ```ts
  case 'activity':
    updated.activity = { phase: ev.phase, at: new Date().toISOString() };
    break;
  ```
  and in the `'final'` and `'error'` cases add `updated.activity = undefined;` (final: the reply landed; error: the note renders, no live pulse).
- `turnEventToServerEvent` stays unchanged (durable activity arrives as a control frame, not an event frame — it never reaches this mapper).

`turnStream.ts`:

- `consumeTurnConnection(resp, highWater, onEvent, onReset?, attemptTracker?, onActivity?)` — in the control-frame branch, before the terminal check:
  ```ts
  } else if (parsed.type === 'activity') {
    const phase = (parsed.payload as { phase?: unknown } | undefined)?.phase;
    if (phase === 'thinking' || phase === 'writing') onActivity?.(phase);
  } else { /* existing terminal handling */ }
  ```
- `runResumableTurnStream` deps: add `onActivity?: (phase: 'thinking' | 'writing') => void`, pass through to `consumeTurnConnection`.

`useTurnStream.ts`: accept `onActivity` in its options object and thread it into `runResumableTurnStream` (mirror how `onReset` flows; read the file and copy its pattern).

`useChatStream.ts`: in the `useTurnStream(activeTurnId, {...})` options add:

```ts
onActivity: (phase) => applyToBubble({ type: 'activity', phase }),
```

(The OFF path needs nothing: `consumeSse` already parses every `data:` block into a `ServerEvent` and `applyEvent` now handles it.)

- [ ] **Step 3: Run tests + typecheck**

`pnpm test tests/ui/ 2>&1 | tail -5` → PASS; `pnpm exec tsc --noEmit` → clean.

- [ ] **Step 4: Commit**

```bash
git add -A && git commit -m "chat: carry turn activity pulses to the live bubble on both transports"
```

---

### Task 6: Working card — phase labels, alive dots, escalating hints

**Files:**
- Modify: `src/ui/chat/Message.tsx` (working card, ~lines 163–197; new `activity` prop)
- Modify: `src/ui/chat/ChatThread.tsx` (pass `activity` from the item; read the file — the streaming flag lives at ~line 86)
- Modify: `src/ui/chat/ChatPanel.tsx` (~line 124: replace the chat-turn `jobLabel(...)` working label with the new pre-activity label)
- Modify: `src/app/globals.css` (~line 137 dot keyframes — add the active variant)
- Modify: `messages/pl.json` (`Chat` namespace)
- Test: `tests/ui/chat/Message.test.tsx` (extend; locate with `ls tests/ui/chat/`)

**Interfaces:**
- Consumes: assistant `ChatItem.activity` (Task 5).
- Produces: `Message` gains prop `activity?: { phase: 'thinking' | 'writing'; at: string }`. New pl.json keys (exact values):
  - `Chat.workingReading`: `"Trener czyta wiadomość…"`
  - `Chat.workingThinking`: `"Trener myśli…"`
  - `Chat.workingSlowHint1`: `"To może chwilę potrwać…"`
  - `Chat.workingSlowHint2`: `"Większe zmiany planu potrafią zająć nawet 2 minuty."`
  - (`writing` reuses existing `Chat.workingChat` = `"Trener pisze odpowiedź…"`.)
- Exported constants from `Message.tsx`: `ACTIVITY_ALIVE_MS = 6_000`, `SLOW_HINT_1_MS = 20_000`, `SLOW_HINT_2_MS = 60_000`.

- [ ] **Step 1: Write failing tests**

Extend the Message test (jsdom + Testing Library; the file already renders `Message` — follow its `NextIntlClientProvider` setup):

```tsx
it('shows the reading label before any activity, then phase labels', () => {
  const { rerender } = renderMsg({ role: 'assistant', text: '', streaming: true });
  expect(screen.getByText('Trener czyta wiadomość…')).toBeInTheDocument();
  rerender(withProps({ activity: { phase: 'thinking', at: new Date().toISOString() } }));
  expect(screen.getByText('Trener myśli…')).toBeInTheDocument();
  rerender(withProps({ activity: { phase: 'writing', at: new Date().toISOString() } }));
  expect(screen.getByText('Trener pisze odpowiedź…')).toBeInTheDocument();
});

it('marks the dots alive while the pulse is fresh and calm when stale', () => {
  vi.useFakeTimers();
  // fresh pulse -> dots have .trainer-dot-active; advance 7s (act + advance timers) -> class gone
});

it('escalates the wait hint at 20s and 60s', () => {
  vi.useFakeTimers();
  // createdAt = now; render streaming card -> no hint
  // advance 21s -> 'To może chwilę potrwać…'
  // advance to 61s -> 'Większe zmiany planu potrafią zająć nawet 2 minuty.'
});
```

Run → FAIL (missing keys/props).

- [ ] **Step 2: Implement**

`messages/pl.json` — add the four keys above to the `Chat` namespace (keep alphabetical/neighbor ordering conventions of the file).

`Message.tsx`:

```ts
export const ACTIVITY_ALIVE_MS = 6_000;
export const SLOW_HINT_1_MS = 20_000;
export const SLOW_HINT_2_MS = 60_000;
```

Add `activity` to props. Inside the component (before `return`), a 1s ticker that runs only while the working card shows (drives BOTH freshness and the hints; `Message` is memoized — the ticker must be internal state):

```ts
const showWorkingCard = !isUser && streaming && !text.trim();
const [, setTick] = useState(0);
// Anchor for the escalating hints: the optimistic bubble's createdAt (set at send time),
// else first render (the reopen-rehydrate case — count from re-attach, not job start).
const anchorRef = useRef<number | null>(null);
if (showWorkingCard && anchorRef.current === null) {
  anchorRef.current = createdAt ? Date.parse(createdAt) : Date.now();
}
useEffect(() => {
  if (!showWorkingCard) return;
  const id = setInterval(() => setTick((n) => n + 1), 1000);
  return () => clearInterval(id);
}, [showWorkingCard]);
const alive = !!activity && Date.now() - Date.parse(activity.at) < ACTIVITY_ALIVE_MS;
const elapsedMs = anchorRef.current !== null ? Date.now() - anchorRef.current : 0;
const slowHint =
  showWorkingCard && elapsedMs >= SLOW_HINT_2_MS
    ? t('workingSlowHint2')
    : showWorkingCard && elapsedMs >= SLOW_HINT_1_MS
      ? t('workingSlowHint1')
      : null;
const phaseLabel = activity
  ? activity.phase === 'writing'
    ? t('workingChat')
    : t('workingThinking')
  : (workingLabel ?? t('trainerWorking'));
```

Working-card JSX: dots get `cn('trainer-dot ...', alive && 'trainer-dot-active')`; the label `<span>` renders `{phaseLabel}`; below `<ToolChips>` add:

```tsx
{slowHint && <p className="text-[10px] italic text-neutral-500">{slowHint}</p>}
```

Guard `Date.parse` results (`Number.isFinite`) — a malformed `createdAt` must fall back to `Date.now()`, not NaN.

`ChatThread.tsx`: pass `activity={item.activity}` to `Message` for assistant items (only meaningful on the streaming last bubble; harmless elsewhere since history rows never carry it).

`ChatPanel.tsx` (~line 124): the chat-turn working label becomes the pre-activity "reading" copy — replace `jobLabel({ type: 'chat_turn', date: null }, t)` with `t('workingReading')` (verify the panel's `t` is the `Chat` namespace; `jobLabel` remains in use for the background strip/queue — do not touch `jobLabels.ts`). Check `ExerciseChatSheet` (grep for `workingLabel`) — if it passes its own label, leave it; the activity phases override once pulses arrive.

`globals.css` — after the existing `.trainer-dot:nth-child(3)` rule:

```css
/* Live pulse: provider tokens are flowing right now — faster, brighter. */
.trainer-dot-active {
  animation-duration: 0.7s;
}
```

(Same `@media (prefers-reduced-motion: reduce)` block already kills the animation for both variants since `.trainer-dot` matches; verify the active class doesn't re-enable it — the block sets `animation: none` on `.trainer-dot`, which `animation-duration` on the extra class cannot revive. If in doubt add `.trainer-dot-active { animation: none; }` inside the media block.)

- [ ] **Step 3: Run tests + typecheck**

`pnpm test tests/ui/chat/ 2>&1 | tail -5` → PASS; `pnpm exec tsc --noEmit` → clean.

- [ ] **Step 4: Commit**

```bash
git add -A && git commit -m "ui: working card phase labels, alive dots, escalating wait hints"
```

---

### Task 7: Polish extras — chip spinner, send-button busy, watch_clip label

**Files:**
- Modify: `src/ui/chat/ToolUseChip.tsx`
- Modify: `src/ui/chat/ChatComposer.tsx` (send button, ~lines 203–213; read the file first)
- Modify: `messages/pl.json` (`Chat.toolLabels.watch_clip`)
- Test: extend the ToolUseChip/Composer tests (locate with `ls tests/ui/chat/`)

**Interfaces:**
- Consumes: `ToolChip.status === undefined` already means "result not yet arrived" (see `applyEvent`: status is set only on `tool_result`).
- Produces: none consumed downstream.

- [ ] **Step 1: Write failing tests**

```tsx
it('spins the gear while the tool is running (no status yet)', () => {
  render(<ToolUseChip name="set_plan_day" />);
  // the gear span carries animate-spin + motion-reduce:animate-none
});
it('does not spin once a status landed', () => {
  render(<ToolUseChip name="set_plan_day" status="ok" summary="OK" />);
});
it('labels watch_clip in Polish', () => {
  render(<ToolUseChip name="watch_clip" />);
  expect(screen.getByText('Oglądam nagranie')).toBeInTheDocument();
});
```

Composer: render with `busy` and assert the send button shows the spinner element (and stays disabled — existing behavior).

Run → FAIL.

- [ ] **Step 2: Implement**

`ToolUseChip.tsx` — the gear span becomes:

```tsx
<span className={cn('opacity-60', status === undefined && 'inline-block animate-spin motion-reduce:animate-none')}>⚙</span>
```

Wait — a chip with `status === undefined` in HISTORY (a turn that errored before `tool_result`) would spin forever. Check `historyItems.ts`: if persisted chips can arrive without status, gate the spinner on a new explicit prop instead: `running?: boolean`, passed from `ToolChips` in `Message.tsx` as `running={streaming && c.status === undefined}` (thread `streaming` into `ToolChips`). Implement the prop version — it's correct in both worlds:

```tsx
export function ToolUseChip({ name, summary, status, running }: { name: string; summary?: string; status?: ToolChipStatus; running?: boolean }) {
  ...
  <span className={cn('opacity-60', running && 'inline-block animate-spin motion-reduce:animate-none')}>⚙</span>
```

And in `Message.tsx`'s `ToolChips`: `<ToolUseChip ... running={streaming && c.status === undefined} />` (add a `streaming` prop to `ToolChips`, passed from the working card call site; the non-working-card call site passes nothing → never spins).

`ChatComposer.tsx` — inside the send button, when `busy` render a spinner in place of the send icon (match the file's existing clip-upload spinner idiom at ~line 142, e.g. a `<span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-neutral-500 border-t-transparent" aria-hidden />`); keep the disabled logic untouched. If the button renders a text label, keep the label and prepend the spinner.

`messages/pl.json` — in `Chat.toolLabels` add `"watch_clip": "Oglądam nagranie"` (place near `analyze_clip`).

- [ ] **Step 3: Run tests + typecheck**

Focused UI tests PASS; `pnpm exec tsc --noEmit` clean.

- [ ] **Step 4: Commit**

```bash
git add -A && git commit -m "ui: running tool-chip spinner, busy send button, watch_clip label"
```

---

### Task 8: Full validation gate

- [ ] **Step 1:** `pnpm test 2>&1 | tail -15` → full suite PASS (~140 files).
- [ ] **Step 2:** `pnpm exec tsc --noEmit` → clean. `pnpm lint` → clean.
- [ ] **Step 3:** `pnpm test:e2e 2>&1 | tail -25` → PASS (needs Docker; a first-run flake on the session-review timing budget → rerun once before investigating, per CLAUDE.md).
- [ ] **Step 4:** `pnpm build 2>&1 | tail -10` → production build succeeds.
- [ ] **Step 5:** Commit any stragglers; do NOT deploy (prod deploy needs explicit user timing confirmation).
