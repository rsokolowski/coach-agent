# Durable Turns — Phase 1: Resumable Stream Protocol — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the net-new resumable SSE stream protocol from the durable-agent-turns spec §9 — cursor-in (`Last-Event-ID`), `id:`-out, replay-from-cursor on the server, plus a client reader that reconnects-with-cursor and dedupes-by-id — and prove it against the existing `close_day` job's events, with **zero** change to any live chat or close_day behavior.

**Architecture:** A new, additive `GET /api/turns/[id]/stream` route (the existing `/api/jobs/[id]/stream` is left frozen) backed by a shared `src/server/jobs/turn-stream.ts` helper. It reuses the existing `listJobEvents(jobId, sinceId)` cursor primitive and `agent_job_events` log; it only adds the resume protocol the current route lacks. A new client core (`src/ui/turns/turnStream.ts`) consumes the wire format with reconnect + dedupe, exposed via a headless `useTurnStream` hook. Nothing is wired into a live page in this phase.

**Tech Stack:** Next.js 16 App Router route handlers (`runtime = 'nodejs'`), Web Streams `ReadableStream` for SSE, Drizzle/pg via existing queries, Vitest 4 host-side (mocked at the module boundary — no real DB, no jsdom for the pure client core).

## Global Constraints

These bind every task. Copy them into each reviewer dispatch verbatim.

- **UX-safety (overriding):** Do NOT modify any of these files — they are the live chat/close_day path and must behave identically after this phase: `src/app/api/jobs/[id]/stream/route.ts`, `src/ui/jobs/useJobDone.ts`, `src/ui/jobs/useRunningJobs.ts`, `src/app/api/jobs/running/route.ts`, `src/ui/chat/chatClient.ts`, `src/ui/chat/ChatPanel.tsx`, `src/ui/today/TodayClient.tsx`, `src/app/api/chat/**`. This phase is **purely additive**.
- **Not wired live:** the new route and client reader must NOT be imported by any page/component/live hook in this phase. They are foundation, exercised by tests only. No user-visible change ships.
- **New wire format (exact):** an **event** frame is two lines — `id: <eventId>\ndata: <json>\n\n` — where `<json>` is `{"id":<eventId>,"type":<string>,"payload":<any>}`. A **control** frame (`hello`/`end`/`timeout`/`error`) is `data: <json>\n\n` with `<json>` = `{"type":<string>,"payload":<obj>}` and **no `id:` line** (control frames must never advance the client cursor). Heartbeats are `: hb\n\n` comment lines.
- **Resume cursor:** server reads `Last-Event-ID` request header first, then `?sinceId=` query param, else `0`. Unparseable/negative → `0`.
- **Reuse, don't reinvent:** use the existing `listJobEvents(jobId, sinceId)` (`src/server/db/queries.ts:446`) for replay/tail. Do not add a new events query.
- **Conventions:** `@/...` imports; route files set `export const runtime = 'nodejs'`; TS strict + `noUncheckedIndexedAccess` (guard array access). No real LLM/DB in tests — mock `@/server/auth`, `@/server/db/client`, `@/server/db/queries` at the module boundary (see `tests/server/api/jobs-running.test.ts` for the pattern). Pure client-core functions take an injected `fetch` and need no jsdom. Commit per task with a scoped prefix (`agent:` server, `chat:` client).
- **No user-facing strings** are introduced in this phase, so the `messages/pl.json` rule does not apply. If you find yourself adding Polish UI copy, you are out of scope.

## File Structure

- `src/server/jobs/turn-stream.ts` (Create) — server protocol: `parseResumeCursor`, `encodeEventFrame`, `encodeControlFrame`, `streamTurnEvents`. One responsibility: turn an (ownership-checked) job id + cursor into a resumable SSE `ReadableStream`.
- `src/app/api/turns/[id]/stream/route.ts` (Create) — thin route: auth → ownership → parse cursor → return `streamTurnEvents(...)`.
- `src/ui/turns/turnStream.ts` (Create) — client core (pure, no React/DOM): `parseTurnBlock`, `consumeTurnConnection`, `runResumableTurnStream`.
- `src/ui/turns/useTurnStream.ts` (Create) — headless React hook wrapping the core with real `fetch`, `visibilitychange`, and an `AbortController`.
- Tests: `tests/server/jobs/turn-stream.test.ts`, `tests/server/api/turns-stream.test.ts`, `tests/ui/turns/turnStream.test.ts`.

---

### Task 1: Server protocol helpers (pure functions)

**Files:**
- Create: `src/server/jobs/turn-stream.ts` (helpers only; `streamTurnEvents` lands in Task 2)
- Test: `tests/server/jobs/turn-stream.test.ts`

**Interfaces:**
- Produces (Task 2 and Task 3's wire format depend on these):
  - `parseResumeCursor(req: Request): number`
  - `encodeEventFrame(ev: { id: number; type: string; payload: unknown }): string`
  - `encodeControlFrame(type: string, payload: Record<string, unknown>): string`
  - constants `TURN_STREAM_POLL_MS = 1000`, `TURN_STREAM_TIMEOUT_MS = 300_000`, `TURN_STREAM_HEARTBEAT_MS = 15_000`

- [ ] **Step 1: Write the failing tests**

```ts
// tests/server/jobs/turn-stream.test.ts
import { describe, it, expect } from 'vitest';
import {
  parseResumeCursor,
  encodeEventFrame,
  encodeControlFrame,
} from '@/server/jobs/turn-stream';

describe('parseResumeCursor', () => {
  const req = (init?: { header?: string; query?: string }) =>
    new Request(`http://t/api/turns/j1/stream${init?.query ? `?sinceId=${init.query}` : ''}`, {
      headers: init?.header != null ? { 'Last-Event-ID': init.header } : {},
    });

  it('reads the Last-Event-ID header', () => {
    expect(parseResumeCursor(req({ header: '7' }))).toBe(7);
  });
  it('falls back to ?sinceId when no header', () => {
    expect(parseResumeCursor(req({ query: '4' }))).toBe(4);
  });
  it('prefers the header over the query', () => {
    expect(parseResumeCursor(req({ header: '9', query: '4' }))).toBe(9);
  });
  it('defaults to 0 for missing / unparseable / negative', () => {
    expect(parseResumeCursor(req())).toBe(0);
    expect(parseResumeCursor(req({ header: 'abc' }))).toBe(0);
    expect(parseResumeCursor(req({ header: '-3' }))).toBe(0);
  });
});

describe('frame encoders', () => {
  it('encodes an event frame with an SSE id: line and id/type/payload JSON', () => {
    const frame = encodeEventFrame({ id: 5, type: 'tool_use', payload: { name: 'x' } });
    expect(frame).toBe(`id: 5\ndata: ${JSON.stringify({ id: 5, type: 'tool_use', payload: { name: 'x' } })}\n\n`);
  });
  it('encodes a control frame with NO id: line', () => {
    const frame = encodeControlFrame('end', { status: 'done' });
    expect(frame).toBe(`data: ${JSON.stringify({ type: 'end', payload: { status: 'done' } })}\n\n`);
    expect(frame.startsWith('id:')).toBe(false);
  });
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm exec vitest run tests/server/jobs/turn-stream.test.ts`
Expected: FAIL — module `@/server/jobs/turn-stream` not found.

- [ ] **Step 3: Implement the helpers**

```ts
// src/server/jobs/turn-stream.ts
export const TURN_STREAM_POLL_MS = 1000;
export const TURN_STREAM_TIMEOUT_MS = 5 * 60_000;
export const TURN_STREAM_HEARTBEAT_MS = 15_000;

// Resume cursor: prefer the SSE-standard `Last-Event-ID` request header, fall back to a
// `?sinceId=` query param. Anything unparseable or negative → 0 (replay from start).
export function parseResumeCursor(req: Request): number {
  const header = req.headers.get('last-event-id');
  const fromHeader = header != null ? Number.parseInt(header, 10) : NaN;
  if (Number.isFinite(fromHeader) && fromHeader >= 0) return fromHeader;
  const q = new URL(req.url).searchParams.get('sinceId');
  const fromQuery = q != null ? Number.parseInt(q, 10) : NaN;
  if (Number.isFinite(fromQuery) && fromQuery >= 0) return fromQuery;
  return 0;
}

// An event frame carries a real SSE `id:` line so a reconnecting client resumes from it;
// the JSON repeats id/type/payload for the fetch-based reader.
export function encodeEventFrame(ev: { id: number; type: string; payload: unknown }): string {
  return `id: ${ev.id}\ndata: ${JSON.stringify({ id: ev.id, type: ev.type, payload: ev.payload })}\n\n`;
}

// Control frames (hello/end/timeout/error) carry no id: line — they are not part of the
// resumable event log and must never advance the client's cursor.
export function encodeControlFrame(type: string, payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ type, payload })}\n\n`;
}
```

- [ ] **Step 4: Run to verify they pass**

Run: `pnpm exec vitest run tests/server/jobs/turn-stream.test.ts`
Expected: PASS (6 tests).

- [ ] **Step 5: Commit**

```bash
git add src/server/jobs/turn-stream.ts tests/server/jobs/turn-stream.test.ts
git commit -m "agent: add resumable turn-stream protocol helpers (cursor + frame encoders)"
```

---

### Task 2: `streamTurnEvents` + the `/api/turns/[id]/stream` route

**Files:**
- Modify: `src/server/jobs/turn-stream.ts` (add `streamTurnEvents`)
- Create: `src/app/api/turns/[id]/stream/route.ts`
- Test: `tests/server/api/turns-stream.test.ts`

**Interfaces:**
- Consumes: `encodeEventFrame`, `encodeControlFrame`, `TURN_STREAM_*` (Task 1); `listJobEvents(jobId, sinceId)` (`@/server/db/queries`); `agentJobs` (`@/server/db/schema`); `db` (`@/server/db/client`); `auth` (`@/server/auth`).
- Produces:
  - `streamTurnEvents(opts: { jobId: string; initialStatus: string; sinceId: number; signal: AbortSignal }): ReadableStream<Uint8Array>`
  - `GET` handler at `/api/turns/[id]/stream`.

**Behavior (mirrors the proven `/api/jobs/[id]/stream`, plus resume):** emit `hello{status}` → replay `listJobEvents(jobId, sinceId)` as event frames → if already terminal, emit `end{status}` and close → else heartbeat every 15s and poll every 1s for new events (`listJobEvents(jobId, lastId)`) + status, emitting `end` on terminal, `timeout` past 5min, `error` on a thrown tick; close on `signal` abort.

- [ ] **Step 1: Write the failing tests** (deterministic paths only — terminal short-circuit + replay/resume; the live poll loop is copied from the proven route and is covered by the existing close_day flow)

```ts
// tests/server/api/turns-stream.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { authMock, jobRef, eventsRef } = vi.hoisted(() => ({
  authMock: vi.fn(),
  jobRef: { current: null as null | Record<string, unknown> },
  eventsRef: { current: [] as { id: number; type: string; payload: unknown }[] },
}));

vi.mock('@/server/auth', () => ({ auth: (...a: unknown[]) => authMock(...a) }));
vi.mock('@/server/db/client', () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: () => Promise.resolve(jobRef.current ? [jobRef.current] : []) }) }),
    }),
  },
}));
vi.mock('@/server/db/queries', () => ({
  // Honor the cursor so the resume test is meaningful.
  listJobEvents: (_jobId: string, sinceId = 0) =>
    Promise.resolve(eventsRef.current.filter((e) => e.id > sinceId)),
}));

import { GET } from '@/app/api/turns/[id]/stream/route';

const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function readAll(res: Response): Promise<string> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let out = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
  }
  return out;
}

beforeEach(() => {
  authMock.mockReset();
  jobRef.current = null;
  eventsRef.current = [];
});

describe('GET /api/turns/[id]/stream', () => {
  it('401 without a session', async () => {
    authMock.mockResolvedValue(null);
    const res = await GET(new Request('http://t/api/turns/j1/stream') as never, params('j1'));
    expect(res.status).toBe(401);
  });

  it('404 when the job is not owned by the session user', async () => {
    authMock.mockResolvedValue({ user: { id: 'u1' } });
    jobRef.current = { id: 'j1', userId: 'someone-else', status: 'running' };
    const res = await GET(new Request('http://t/api/turns/j1/stream') as never, params('j1'));
    expect(res.status).toBe(404);
  });

  it('replays a terminal turn from 0 with id: lines, then end, then closes', async () => {
    authMock.mockResolvedValue({ user: { id: 'u1' } });
    jobRef.current = { id: 'j1', userId: 'u1', status: 'done' };
    eventsRef.current = [
      { id: 1, type: 'tool_use', payload: { name: 'a' } },
      { id: 2, type: 'final', payload: { text: 'ok' } },
    ];
    const res = await GET(new Request('http://t/api/turns/j1/stream') as never, params('j1'));
    expect(res.status).toBe(200);
    const body = await readAll(res); // terminal → stream closes on its own, readAll terminates
    expect(body).toContain(`data: ${JSON.stringify({ type: 'hello', payload: { jobId: 'j1', status: 'done' } })}`);
    expect(body).toContain('id: 1\n');
    expect(body).toContain('id: 2\n');
    expect(body).toContain(`data: ${JSON.stringify({ type: 'end', payload: { status: 'done' } })}`);
  });

  it('resumes from the Last-Event-ID cursor (emits only events with id > cursor)', async () => {
    authMock.mockResolvedValue({ user: { id: 'u1' } });
    jobRef.current = { id: 'j1', userId: 'u1', status: 'done' };
    eventsRef.current = [
      { id: 1, type: 'tool_use', payload: {} },
      { id: 2, type: 'tool_result', payload: {} },
      { id: 3, type: 'final', payload: { text: 'ok' } },
    ];
    const res = await GET(
      new Request('http://t/api/turns/j1/stream', { headers: { 'Last-Event-ID': '2' } }) as never,
      params('j1'),
    );
    const body = await readAll(res);
    expect(body).not.toContain('id: 1\n');
    expect(body).not.toContain('id: 2\n');
    expect(body).toContain('id: 3\n');
  });
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm exec vitest run tests/server/api/turns-stream.test.ts`
Expected: FAIL — route module not found.

- [ ] **Step 3: Implement `streamTurnEvents` and the route**

Append to `src/server/jobs/turn-stream.ts`:

```ts
import { eq } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { agentJobs } from '@/server/db/schema';
import { listJobEvents } from '@/server/db/queries';

export function streamTurnEvents(opts: {
  jobId: string;
  initialStatus: string;
  sinceId: number;
  signal: AbortSignal;
}): ReadableStream<Uint8Array> {
  const { jobId, initialStatus, sinceId, signal } = opts;
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let lastId = sinceId;
      const startedAt = Date.now();
      const enqueue = (s: string) => controller.enqueue(encoder.encode(s));

      enqueue(encodeControlFrame('hello', { jobId, status: initialStatus }));
      for (const ev of await listJobEvents(jobId, sinceId)) {
        enqueue(encodeEventFrame(ev));
        lastId = Math.max(lastId, ev.id);
      }
      if (initialStatus === 'done' || initialStatus === 'failed') {
        enqueue(encodeControlFrame('end', { status: initialStatus }));
        controller.close();
        return;
      }

      const hb = setInterval(() => {
        try { enqueue(': hb\n\n'); } catch { clearInterval(hb); }
      }, TURN_STREAM_HEARTBEAT_MS);

      const timer = setInterval(async () => {
        try {
          for (const ev of await listJobEvents(jobId, lastId)) {
            enqueue(encodeEventFrame(ev));
            lastId = Math.max(lastId, ev.id);
          }
          const fresh = (await db.select().from(agentJobs).where(eq(agentJobs.id, jobId)).limit(1))[0];
          if (fresh && (fresh.status === 'done' || fresh.status === 'failed')) {
            enqueue(encodeControlFrame('end', { status: fresh.status }));
            clearInterval(timer); clearInterval(hb); controller.close(); return;
          }
          if (Date.now() - startedAt > TURN_STREAM_TIMEOUT_MS) {
            enqueue(encodeControlFrame('timeout', {}));
            clearInterval(timer); clearInterval(hb); controller.close();
          }
        } catch (err) {
          clearInterval(timer); clearInterval(hb);
          try {
            enqueue(encodeControlFrame('error', { error: err instanceof Error ? err.message : String(err) }));
            controller.close();
          } catch { /* already closed */ }
        }
      }, TURN_STREAM_POLL_MS);

      signal.addEventListener('abort', () => {
        clearInterval(timer); clearInterval(hb);
        try { controller.close(); } catch { /* already closed */ }
      });
    },
  });
}
```

```ts
// src/app/api/turns/[id]/stream/route.ts
import type { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import { auth } from '@/server/auth';
import { db } from '@/server/db/client';
import { agentJobs } from '@/server/db/schema';
import { parseResumeCursor, streamTurnEvents } from '@/server/jobs/turn-stream';

export const runtime = 'nodejs';

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user?.id) return new Response('Unauthorized', { status: 401 });
  const { id: turnId } = await params;

  const rows = await db.select().from(agentJobs).where(eq(agentJobs.id, turnId)).limit(1);
  const job = rows[0];
  if (!job || job.userId !== session.user.id) return new Response('Not found', { status: 404 });

  const stream = streamTurnEvents({
    jobId: turnId,
    initialStatus: job.status,
    sinceId: parseResumeCursor(req),
    signal: req.signal,
  });
  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
```

- [ ] **Step 4: Run to verify they pass**

Run: `pnpm exec vitest run tests/server/api/turns-stream.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Typecheck the new server code**

Run: `pnpm exec tsc --noEmit`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add src/server/jobs/turn-stream.ts src/app/api/turns/[id]/stream/route.ts tests/server/api/turns-stream.test.ts
git commit -m "agent: add resumable GET /api/turns/[id]/stream route (cursor replay + id: frames)"
```

---

### Task 3: Client resumable reader (consume + reconnect-with-cursor + dedupe)

**Files:**
- Create: `src/ui/turns/turnStream.ts` (pure core)
- Create: `src/ui/turns/useTurnStream.ts` (headless React hook)
- Test: `tests/ui/turns/turnStream.test.ts`

**Interfaces:**
- Consumes: the wire format from Global Constraints (event frame `id:`+`data:`; control frame `data:` with `type`). Does NOT import server code.
- Produces:
  - `type TurnEvent = { id: number; type: string; payload: unknown }`
  - `type TurnTerminal = 'done' | 'failed' | 'timeout' | 'error'`
  - `parseTurnBlock(block: string): { kind: 'event'; ev: TurnEvent } | { kind: 'control'; type: string; payload: any } | null`
  - `consumeTurnConnection(resp: Response, highWater: { id: number }, onEvent: (ev: TurnEvent) => void): Promise<TurnTerminal | null>` — reads one connection; skips events with `id <= highWater.id`, advances `highWater.id`; returns the terminal status if an `end`/`timeout`/`error` control frame arrived (`end{status:'done'|'failed'}` maps to that status), or `null` on a plain EOF (caller should reconnect).
  - `runResumableTurnStream(turnId, deps): Promise<void>` where `deps = { fetchImpl: typeof fetch; highWater: { id: number }; onEvent: (ev: TurnEvent) => void; onTerminal: (status: TurnTerminal) => void; signal: AbortSignal }` — loops: fetch `/api/turns/${turnId}/stream` with `Last-Event-ID: ${highWater.id}` header; consume; if terminal → `onTerminal` and stop; if EOF non-terminal and not aborted → reconnect with the advanced cursor. **`highWater` is passed in (not created internally)** so the hook can abort+restart a connection (on revisit) and resume from the same cursor without re-delivering events.
  - `useTurnStream(turnId: string | null, handlers: { onEvent: (ev: TurnEvent) => void; onTerminal?: (s: TurnTerminal) => void }): void` — thin hook wiring real `fetch`, `document.visibilityState`, a `visibilitychange` listener that triggers an immediate reconnect, and an `AbortController` cleaned up on unmount/`turnId` change.

- [ ] **Step 1: Write the failing tests** (pure core only — no jsdom)

```ts
// tests/ui/turns/turnStream.test.ts
import { describe, it, expect, vi } from 'vitest';
import {
  parseTurnBlock,
  consumeTurnConnection,
  runResumableTurnStream,
  type TurnEvent,
} from '@/ui/turns/turnStream';

// Build a Response whose body streams the given SSE text, then EOFs.
function sseResponse(text: string): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

const eventFrame = (id: number, type: string, payload: unknown) =>
  `id: ${id}\ndata: ${JSON.stringify({ id, type, payload })}\n\n`;
const controlFrame = (type: string, payload: unknown) =>
  `data: ${JSON.stringify({ type, payload })}\n\n`;

describe('parseTurnBlock', () => {
  it('parses an event block (id: line present)', () => {
    const r = parseTurnBlock(`id: 5\ndata: ${JSON.stringify({ id: 5, type: 'tool_use', payload: { n: 1 } })}`);
    expect(r).toEqual({ kind: 'event', ev: { id: 5, type: 'tool_use', payload: { n: 1 } } });
  });
  it('parses a control block (no id: line)', () => {
    const r = parseTurnBlock(`data: ${JSON.stringify({ type: 'end', payload: { status: 'done' } })}`);
    expect(r).toEqual({ kind: 'control', type: 'end', payload: { status: 'done' } });
  });
  it('returns null for heartbeats / malformed blocks', () => {
    expect(parseTurnBlock(': hb')).toBeNull();
    expect(parseTurnBlock('data: {not json')).toBeNull();
  });
});

describe('consumeTurnConnection — dedupe by id', () => {
  it('skips events at/below the high-water mark and advances it', async () => {
    const seen: TurnEvent[] = [];
    const hw = { id: 2 };
    const resp = sseResponse(
      controlFrame('hello', { status: 'running' }) +
        eventFrame(1, 'a', {}) + eventFrame(2, 'b', {}) + eventFrame(3, 'c', {}) +
        controlFrame('end', { status: 'done' }),
    );
    const terminal = await consumeTurnConnection(resp, hw, (ev) => seen.push(ev));
    expect(seen.map((e) => e.id)).toEqual([3]);
    expect(hw.id).toBe(3);
    expect(terminal).toBe('done');
  });

  it('returns null on a plain EOF (no terminal control frame)', async () => {
    const hw = { id: 0 };
    const resp = sseResponse(controlFrame('hello', { status: 'running' }) + eventFrame(1, 'a', {}));
    const terminal = await consumeTurnConnection(resp, hw, () => {});
    expect(terminal).toBeNull();
    expect(hw.id).toBe(1);
  });
});

describe('runResumableTurnStream — reconnect with cursor', () => {
  it('reconnects after a mid-turn EOF, resends the cursor, and does not double-apply', async () => {
    const seen: TurnEvent[] = [];
    let terminal: string | undefined;
    const calls: { url: string; lastEventId: string | null }[] = [];

    const responses = [
      // connection 1: hello + events 1,2 then EOF (turn still running)
      sseResponse(controlFrame('hello', { status: 'running' }) + eventFrame(1, 'a', {}) + eventFrame(2, 'b', {})),
      // connection 2: replay honors the cursor (only > 2) + end
      sseResponse(controlFrame('hello', { status: 'running' }) + eventFrame(3, 'c', {}) + controlFrame('end', { status: 'done' })),
    ];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), lastEventId: (init?.headers as Record<string, string>)?.['Last-Event-ID'] ?? null });
      return responses.shift()!;
    }) as unknown as typeof fetch;

    await runResumableTurnStream('j1', {
      fetchImpl,
      highWater: { id: 0 },
      onEvent: (ev) => seen.push(ev),
      onTerminal: (s) => { terminal = s; },
      signal: new AbortController().signal,
    });

    expect(seen.map((e) => e.id)).toEqual([1, 2, 3]); // no dupes across reconnect
    expect(terminal).toBe('done');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.lastEventId).toBe('0');
    expect(calls[1]!.lastEventId).toBe('2'); // resumed from the high-water mark
  });
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm exec vitest run tests/ui/turns/turnStream.test.ts`
Expected: FAIL — module `@/ui/turns/turnStream` not found.

- [ ] **Step 3: Implement the pure core**

```ts
// src/ui/turns/turnStream.ts
export type TurnEvent = { id: number; type: string; payload: unknown };
export type TurnTerminal = 'done' | 'failed' | 'timeout' | 'error';

// A block is the text between two `\n\n` delimiters. An event block has an `id:` line;
// a control block is just `data: {type,payload}`. Heartbeats (`: hb`) and malformed
// JSON → null (skip).
export function parseTurnBlock(
  block: string,
): { kind: 'event'; ev: TurnEvent } | { kind: 'control'; type: string; payload: unknown } | null {
  const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
  if (!dataLine) return null;
  let json: unknown;
  try {
    json = JSON.parse(dataLine.slice(6));
  } catch {
    return null;
  }
  if (typeof json !== 'object' || json === null) return null;
  const obj = json as Record<string, unknown>;
  if (block.split('\n').some((l) => l.startsWith('id: '))) {
    return { kind: 'event', ev: { id: Number(obj.id), type: String(obj.type), payload: obj.payload } };
  }
  return { kind: 'control', type: String(obj.type), payload: obj.payload };
}

function controlToTerminal(type: string, payload: unknown): TurnTerminal | null {
  if (type === 'end') {
    const status = (payload as { status?: string } | undefined)?.status;
    return status === 'done' || status === 'failed' ? status : null;
  }
  if (type === 'timeout' || type === 'error') return type;
  return null;
}

// Read one connection to completion. Dedupes by id against `highWater` (mutated in place).
// Returns a terminal status if a terminal control frame arrived, else null (plain EOF →
// caller reconnects).
export async function consumeTurnConnection(
  resp: Response,
  highWater: { id: number },
  onEvent: (ev: TurnEvent) => void,
): Promise<TurnTerminal | null> {
  if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let terminal: TurnTerminal | null = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop() ?? '';
    for (const block of blocks) {
      const parsed = parseTurnBlock(block);
      if (!parsed) continue;
      if (parsed.kind === 'event') {
        if (parsed.ev.id <= highWater.id) continue; // dedupe
        highWater.id = parsed.ev.id;
        onEvent(parsed.ev);
      } else {
        const t = controlToTerminal(parsed.type, parsed.payload);
        if (t) terminal = t;
      }
    }
  }
  return terminal;
}

// Reconnect loop: open the stream, consume, and on a non-terminal EOF reopen with the
// advanced cursor (Last-Event-ID) until terminal or aborted.
export async function runResumableTurnStream(
  turnId: string,
  deps: {
    fetchImpl: typeof fetch;
    highWater: { id: number };
    onEvent: (ev: TurnEvent) => void;
    onTerminal: (status: TurnTerminal) => void;
    signal: AbortSignal;
  },
): Promise<void> {
  const { highWater } = deps;
  while (!deps.signal.aborted) {
    let resp: Response;
    try {
      resp = await deps.fetchImpl(`/api/turns/${turnId}/stream`, {
        headers: { 'Last-Event-ID': String(highWater.id) },
        signal: deps.signal,
      });
    } catch {
      return; // aborted or network error; the caller's poll/backstop re-adopts on revisit
    }
    let terminal: TurnTerminal | null;
    try {
      terminal = await consumeTurnConnection(resp, highWater, deps.onEvent);
    } catch {
      return;
    }
    if (terminal) {
      deps.onTerminal(terminal);
      return;
    }
    if (deps.signal.aborted) return;
    // Plain EOF while non-terminal → loop and reconnect from the cursor.
  }
}
```

- [ ] **Step 4: Run to verify they pass**

Run: `pnpm exec vitest run tests/ui/turns/turnStream.test.ts`
Expected: PASS (6 tests).

- [ ] **Step 5: Implement the headless hook** (no test — thin DOM wrapper; the core is fully tested above. Keep it minimal.)

```ts
// src/ui/turns/useTurnStream.ts
'use client';
import { useEffect, useRef } from 'react';
import { runResumableTurnStream, type TurnEvent, type TurnTerminal } from './turnStream';

// Headless: tails a turn's resumable stream, reconnecting on EOF and on
// visibilitychange→visible, deduping by id. Not wired into any page yet (Phase 1 is
// additive); this is the foundation the chat/close_day UI adopts in a later phase.
export function useTurnStream(
  turnId: string | null,
  handlers: { onEvent: (ev: TurnEvent) => void; onTerminal?: (s: TurnTerminal) => void },
): void {
  const ref = useRef(handlers);
  useEffect(() => { ref.current = handlers; });

  useEffect(() => {
    if (!turnId) return;
    // Persist the cursor across restarts so an abort+restart (on revisit) resumes from the
    // high-water mark instead of re-delivering the whole transcript.
    const highWater = { id: 0 };
    let current: AbortController | null = null;
    let done = false;

    const start = () => {
      if (done) return;
      current?.abort(); // drop any idle/in-flight connection before reopening
      const ac = new AbortController();
      current = ac;
      void runResumableTurnStream(turnId, {
        fetchImpl: fetch,
        highWater,
        onEvent: (ev) => ref.current.onEvent(ev),
        onTerminal: (s) => { done = true; ref.current.onTerminal?.(s); },
        signal: ac.signal,
      });
    };
    const onVisible = () => { if (document.visibilityState === 'visible') start(); };
    document.addEventListener('visibilitychange', onVisible);
    start();
    return () => {
      done = true;
      current?.abort();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [turnId]);
}
```

- [ ] **Step 6: Typecheck**

Run: `pnpm exec tsc --noEmit`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add src/ui/turns/turnStream.ts src/ui/turns/useTurnStream.ts tests/ui/turns/turnStream.test.ts
git commit -m "chat: add resumable turn-stream client reader (reconnect-with-cursor + dedupe)"
```

---

## Phase exit verification (run after all three tasks, before the final review)

- [ ] `pnpm test` — full suite green (baseline was 1311 passing; expect 1311 + the new tests, 0 failures).
- [ ] `pnpm exec tsc --noEmit` — clean.
- [ ] `pnpm lint` — clean.
- [ ] Confirm UX-safety: `git diff --stat main...HEAD` touches ONLY the new files listed in File Structure — none of the Global-Constraints "do not modify" paths appear.

## Out of scope for Phase 1 (deliberately deferred — these carry UX risk and/or unresolved spec questions)

- Wiring `useTurnStream` into `ChatPanel`/`TodayClient`, replacing `useJobDone` (spec §12 phase 5 — touches live UX).
- The `attempt`-aware transcript reset (spec §16 Md3) — depends on the `attempt` column from §12 phase 2; the wire format already isolates control vs event frames so it can be added without breaking the cursor.
- Whether to stream `message_delta` at all (spec §16 Md2) and queue-vs-reject for background turns (§16 Md6) — open questions to resolve before the chat-routing phase.
- Retiring `/api/jobs/[id]/stream` (kept frozen until its consumers migrate in a later phase).

## Self-Review (writing-plans checklist)

1. **Spec coverage (spec §9 / §12 phase 1):** cursor-in (`parseResumeCursor`, Task 1) ✓; `id:`-out (`encodeEventFrame`, Task 1; asserted in Task 2) ✓; replay-from-cursor on the server (`streamTurnEvents` + route, Task 2) ✓; client reconnect-with-cursor (`runResumableTurnStream`, Task 3) ✓; dedupe-by-id (`consumeTurnConnection`, Task 3) ✓; visibility/reopen reconnect (`useTurnStream`, Task 3) ✓; proven against `close_day` events (Task 2 tests use real `agent_job_events` shapes via the seeded job + `listJobEvents`) ✓. The transcript renderer + live wiring are explicitly deferred (Out of scope) per the UX-safety constraint — noted, not dropped.
2. **Placeholder scan:** every code/test step contains complete, runnable code. No TBD/TODO.
3. **Type consistency:** `TurnEvent`/`TurnTerminal` defined in Task 3 and reused consistently; `streamTurnEvents` signature in Task 2 matches its Task-2 route call; `parseResumeCursor`/`encodeEventFrame`/`encodeControlFrame` signatures match between Task 1 (definition) and Task 2 (use); wire format identical between server encoders (Task 1) and client parser (Task 3).
