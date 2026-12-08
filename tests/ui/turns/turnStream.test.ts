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
const helloFrame = (status: string, attempt: number) =>
  controlFrame('hello', { jobId: 'j1', status, attempt });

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
  it('returns null for an event block whose id is non-numeric (NaN guard)', () => {
    expect(parseTurnBlock(`id: x\ndata: ${JSON.stringify({ id: 'x', type: 'a', payload: {} })}`)).toBeNull();
  });
  it('returns null for an event block missing an id field', () => {
    expect(parseTurnBlock(`id: 1\ndata: ${JSON.stringify({ type: 'a', payload: {} })}`)).toBeNull();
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

  it('skips a garbled non-numeric-id frame and never poisons highWater with NaN', async () => {
    const seen: TurnEvent[] = [];
    const hw = { id: 0 };
    const garbled = `id: x\ndata: ${JSON.stringify({ id: 'x', type: 'a', payload: {} })}\n\n`;
    const resp = sseResponse(garbled + eventFrame(1, 'b', {}));
    const terminal = await consumeTurnConnection(resp, hw, (ev) => seen.push(ev));
    expect(terminal).toBeNull();
    expect(seen.map((e) => e.id)).toEqual([1]); // only the valid frame delivered
    expect(hw.id).toBe(1); // not NaN
  });

  // Md3: a `reset{attempt}` control frame mid-stream rewinds the cursor and fires onReset so
  // the consumer can drop the prior attempt's rendered output before the new events arrive.
  it('on a reset frame: rewinds highWater to 0, calls onReset, then delivers the new events', async () => {
    const seen: TurnEvent[] = [];
    let resets = 0;
    const hw = { id: 4 }; // already rendered attempt-1 events up to id 4
    const resp = sseResponse(
      helloFrame('running', 1) +
        eventFrame(5, 'late-1', {}) + // a straggling attempt-1 event (id 5)
        controlFrame('reset', { attempt: 2 }) +
        eventFrame(1, 'a2', {}) + // attempt-2 events restart at fresh ids
        eventFrame(2, 'b2', {}) +
        controlFrame('end', { status: 'done' }),
    );
    const terminal = await consumeTurnConnection(resp, hw, (ev) => seen.push(ev), () => { resets += 1; });
    expect(resets).toBe(1);
    expect(terminal).toBe('done');
    // The id-5 straggler was applied (it's > 4), then the reset rewound the cursor so the
    // lower-id attempt-2 events (1,2) are NOT deduped away.
    expect(seen.map((e) => e.id)).toEqual([5, 1, 2]);
    expect(hw.id).toBe(2);
  });

  // An `activity` control frame carries a live-turn pulse (thinking/writing). It fires onActivity
  // but is neither an event (no id → never advances highWater) nor a terminal (the loop keeps
  // reading). An unknown/missing phase is dropped (no callback).
  it('fires onActivity for activity control frames with a valid phase, without advancing highWater or terminating', async () => {
    const seen: TurnEvent[] = [];
    const phases: string[] = [];
    const hw = { id: 3 };
    const resp = sseResponse(
      helloFrame('running', 1) +
        controlFrame('activity', { phase: 'writing', at: '2026-01-01T00:00:00.000Z' }) +
        controlFrame('activity', { phase: 'bogus' }) + // unknown phase → dropped
        controlFrame('activity', {}) + // missing phase → dropped
        eventFrame(4, 'a', {}) +
        controlFrame('end', { status: 'done' }),
    );
    const terminal = await consumeTurnConnection(
      resp,
      hw,
      (ev) => seen.push(ev),
      undefined,
      undefined,
      (phase) => phases.push(phase),
    );
    expect(phases).toEqual(['writing']); // only the valid phase fired
    expect(seen.map((e) => e.id)).toEqual([4]); // the real event still delivered
    expect(hw.id).toBe(4); // activity frames didn't poison the cursor (would be 3 before the event)
    expect(terminal).toBe('done'); // activity is not terminal; the end frame is
  });

  it('a reset with the SAME or lower attempt is a no-op (never rewinds)', async () => {
    const seen: TurnEvent[] = [];
    let resets = 0;
    const hw = { id: 0 };
    const resp = sseResponse(
      helloFrame('running', 2) +
        eventFrame(1, 'a', {}) +
        controlFrame('reset', { attempt: 2 }) + // same attempt → ignore
        eventFrame(2, 'b', {}) +
        controlFrame('end', { status: 'done' }),
    );
    const terminal = await consumeTurnConnection(resp, hw, (ev) => seen.push(ev), () => { resets += 1; });
    expect(resets).toBe(0);
    expect(terminal).toBe('done');
    expect(seen.map((e) => e.id)).toEqual([1, 2]);
    expect(hw.id).toBe(2);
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
      delayMs: () => 0, // keep the test instant (no real backoff sleeps)
    });

    expect(seen.map((e) => e.id)).toEqual([1, 2, 3]); // no dupes across reconnect
    expect(terminal).toBe('done');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.lastEventId).toBe('0');
    expect(calls[1]!.lastEventId).toBe('2'); // resumed from the high-water mark
  });

  // Md3: a reconnect whose hello.attempt is higher than the tracked attempt means the turn
  // was re-claimed while the client was disconnected. The reader must reset (rewind cursor +
  // onReset) so the new attempt's lower-id events aren't deduped against the stale render.
  it('resets on a reconnect whose hello.attempt is higher than the tracked attempt', async () => {
    const seen: TurnEvent[] = [];
    let resets = 0;
    let terminal: string | undefined;
    const highWater = { id: 2 };
    const responses = [
      // connection 1: attempt 1, hello + an event, then EOF (turn still running).
      sseResponse(helloFrame('running', 1) + eventFrame(3, 'a1', {})),
      // connection 2 (reconnect): a re-claim bumped the attempt to 2; the events restarted at
      // fresh low ids. Without the reset, ids 1,2 would be deduped against the stale cursor.
      sseResponse(
        helloFrame('running', 2) +
          eventFrame(1, 'a2', {}) +
          eventFrame(2, 'b2', {}) +
          controlFrame('end', { status: 'done' }),
      ),
    ];
    const fetchImpl = vi.fn(async () => responses.shift()!) as unknown as typeof fetch;
    await runResumableTurnStream('j1', {
      fetchImpl,
      highWater,
      onEvent: (ev) => seen.push(ev),
      onReset: () => { resets += 1; },
      onTerminal: (s) => { terminal = s; },
      signal: new AbortController().signal,
      delayMs: () => 0,
    });
    expect(resets).toBe(1);
    expect(terminal).toBe('done');
    // id 3 (attempt 1) applied, then reset, then the attempt-2 ids 1,2 — no dedupe loss.
    expect(seen.map((e) => e.id)).toEqual([3, 1, 2]);
  });

  // The hook (useTurnStream) restarts runResumableTurnStream on visibilitychange, reusing the
  // SAME persisted highWater + attemptTracker. A re-claim that happened while hidden bumps the
  // attempt; the restart's reconnect must still detect hello.attempt > the persisted baseline
  // and reset (a fresh per-run tracker would treat it as a new baseline and miss the bump).
  it('persists the attempt baseline across a restart so a hidden-window re-claim still resets', async () => {
    const sharedHighWater = { id: 7 };
    const sharedTracker = { attempt: 1 }; // baseline established by the first run (attempt 1)
    const seen: TurnEvent[] = [];
    let resets = 0;

    // The restart's reconnect: hello.attempt 2 (re-claimed while hidden) → must reset.
    const responses = [
      sseResponse(
        helloFrame('running', 2) +
          eventFrame(8, 'a2', {}) +
          eventFrame(9, 'b2', {}) +
          controlFrame('end', { status: 'done' }),
      ),
    ];
    const fetchImpl = vi.fn(async () => responses.shift()!) as unknown as typeof fetch;
    await runResumableTurnStream('j1', {
      fetchImpl,
      highWater: sharedHighWater,
      attemptTracker: sharedTracker,
      onEvent: (ev) => seen.push(ev),
      onReset: () => { resets += 1; },
      onTerminal: () => {},
      signal: new AbortController().signal,
      delayMs: () => 0,
    });
    expect(resets).toBe(1); // the persisted baseline (1) < hello.attempt (2) → reset
    // After the reset rewound highWater to 0, the attempt-2 events (ids 8,9, which happen to be
    // higher than the stale cursor 7 anyway) are delivered fresh — and the stale render is
    // cleared by the consumer's onReset.
    expect(seen.map((e) => e.id)).toEqual([8, 9]);
    expect(sharedTracker.attempt).toBe(2);
  });

  it('does NOT reset on a same-attempt reconnect (normal resume from the cursor)', async () => {
    const seen: TurnEvent[] = [];
    let resets = 0;
    let terminal: string | undefined;
    const calls: (string | null)[] = [];
    const responses = [
      sseResponse(helloFrame('running', 1) + eventFrame(1, 'a', {}) + eventFrame(2, 'b', {})),
      sseResponse(helloFrame('running', 1) + eventFrame(3, 'c', {}) + controlFrame('end', { status: 'done' })),
    ];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push((init?.headers as Record<string, string>)?.['Last-Event-ID'] ?? null);
      return responses.shift()!;
    }) as unknown as typeof fetch;
    await runResumableTurnStream('j1', {
      fetchImpl,
      highWater: { id: 0 },
      onEvent: (ev) => seen.push(ev),
      onReset: () => { resets += 1; },
      onTerminal: (s) => { terminal = s; },
      signal: new AbortController().signal,
      delayMs: () => 0,
    });
    expect(resets).toBe(0); // same attempt → resume, never reset
    expect(terminal).toBe('done');
    expect(seen.map((e) => e.id)).toEqual([1, 2, 3]); // no dupes, resumed from cursor
    expect(calls[1]).toBe('2'); // reconnect resumed at the high-water mark, not 0
  });

  it('retries after a non-ok response and self-heals to the real terminal (no synthetic error)', async () => {
    const seen: TurnEvent[] = [];
    let terminal: string | undefined;
    const delaySpy = vi.fn<(attempt: number) => number>(() => 0);
    const responses = [
      new Response('nope', { status: 404 }),
      sseResponse(controlFrame('hello', { status: 'running' }) + eventFrame(1, 'a', {}) + controlFrame('end', { status: 'done' })),
    ];
    const fetchImpl = vi.fn(async () => responses.shift()!) as unknown as typeof fetch;
    await runResumableTurnStream('j1', {
      fetchImpl,
      highWater: { id: 0 },
      onEvent: (ev) => seen.push(ev),
      onTerminal: (s) => { terminal = s; },
      signal: new AbortController().signal,
      delayMs: delaySpy,
    });
    expect(terminal).toBe('done');
    expect(seen.map((e) => e.id)).toEqual([1]);
    expect(delaySpy).toHaveBeenCalledWith(1); // backoff applied to the failed (404) attempt
  });
});
