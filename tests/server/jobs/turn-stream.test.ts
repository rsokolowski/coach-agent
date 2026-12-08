import { describe, it, expect, vi, afterEach } from 'vitest';

const { jobRef, listJobEventsMock } = vi.hoisted(() => ({
  // The single agent_jobs row the poll loop re-queries; mutate `.current` mid-stream to
  // simulate a re-claim (status / attempt change).
  jobRef: { current: null as null | Record<string, unknown> },
  listJobEventsMock: vi.fn(),
}));

// The pure helpers under test never touch the db, but the module also exports
// streamTurnEvents, which imports the db client + queries (both throw on load without
// DATABASE_URL). Stub them at the boundary per CLAUDE.md rule #9. The db mock resolves
// the poll loop's `select().from(agentJobs).where(...).limit(1)` to the current job ref.
vi.mock('@/server/db/client', () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: () => Promise.resolve(jobRef.current ? [jobRef.current] : []) }) }),
    }),
  },
}));
vi.mock('@/server/db/queries', () => ({ listJobEvents: (...a: unknown[]) => listJobEventsMock(...a) }));

import {
  parseResumeCursor,
  encodeEventFrame,
  encodeControlFrame,
  streamTurnEvents,
  TURN_STREAM_POLL_MS,
  turnStreamTimeoutMs,
  ACTIVITY_FRESH_MS,
} from '@/server/jobs/turn-stream';
import { turnMaxMs } from '@/server/jobs/constants';
import { __setConfigForTests } from '@/server/config';
import { testConfig } from '../../helpers/config';

describe('turnStreamTimeoutMs invariant', () => {
  afterEach(() => {
    __setConfigForTests(null);
  });

  it('stays above one turn budget so a long turn is not cut off by a premature timeout frame', () => {
    // Coupled to turnMaxMs(): a stream budget at/below the turn budget would `timeout` a healthy
    // long turn right before its reply lands. Must scale alongside any turnMaxMs increase.
    __setConfigForTests(testConfig({ chat: { turnMaxMs: 123_456 } }));
    expect(turnStreamTimeoutMs()).toBeGreaterThan(turnMaxMs());
  });
});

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

describe('streamTurnEvents — attempt-aware reset (Md3)', () => {
  afterEach(() => {
    vi.useRealTimers();
    listJobEventsMock.mockReset();
    jobRef.current = null;
  });

  // Read the SSE body to completion into discrete `\n\n`-delimited blocks. Returns a promise
  // that resolves once the stream closes; the caller drives the poll loop by advancing fake
  // timers (each tick may enqueue more chunks, which resolve the in-flight read). A blocking
  // `reader.read()` with no pending chunk simply suspends until the next advance enqueues one.
  function collect(stream: ReadableStream<Uint8Array>): { blocks: string[]; done: Promise<void> } {
    const reader = stream.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const blocks: string[] = [];
    const done = (async () => {
      for (;;) {
        const { value, done: d } = await reader.read();
        if (d) break;
        buf += dec.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop() ?? '';
        for (const p of parts) if (p.trim()) blocks.push(p);
      }
    })();
    return { blocks, done };
  }

  it('hello carries the initial attempt', async () => {
    vi.useFakeTimers();
    jobRef.current = { id: 'j1', userId: 'u1', status: 'done', attempt: 3 };
    listJobEventsMock.mockResolvedValue([]);
    const stream = streamTurnEvents({
      jobId: 'j1',
      initialStatus: 'done',
      initialAttempt: 3,
      sinceId: 0,
      signal: new AbortController().signal,
    });
    // status 'done' → start() replays then closes synchronously; no poll ticks needed.
    const { blocks, done } = collect(stream);
    await done;
    expect(blocks.some((b) => b.includes('"type":"hello"') && b.includes('"attempt":3'))).toBe(true);
  });

  it('hello reflects the CURRENT job attempt re-read at open, not the route snapshot (reconnect race)', async () => {
    vi.useFakeTimers();
    // The route passed initialAttempt=1 (its snapshot), but a re-claim landed before this stream
    // opened: the job row is now attempt 2. hello must carry 2 so a reconnecting client whose
    // tracked baseline is 1 detects the bump and resets (§16 Md3 initial-replay race).
    jobRef.current = { id: 'j1', userId: 'u1', status: 'done', attempt: 2 };
    listJobEventsMock.mockResolvedValue([]);
    const stream = streamTurnEvents({
      jobId: 'j1',
      initialStatus: 'running', // stale route snapshot
      initialAttempt: 1, // stale route snapshot
      sinceId: 0,
      signal: new AbortController().signal,
    });
    const { blocks, done } = collect(stream);
    await done;
    expect(blocks.some((b) => b.includes('"type":"hello"') && b.includes('"attempt":2'))).toBe(true);
    expect(blocks.some((b) => b.includes('"type":"hello"') && b.includes('"attempt":1'))).toBe(false);
    // The re-read status (done) also wins, so the stream replays + ends without polling.
    expect(blocks.some((b) => b.includes('"type":"end"'))).toBe(true);
  });

  it('emits reset{attempt} and replays from id 0 when the polled attempt increases mid-stream', async () => {
    vi.useFakeTimers();
    // Attempt 1: client already has events 1,2 (cursor handed in as sinceId=2). The poll
    // first returns nothing new (still attempt 1), then a re-claim bumps to attempt 2 and the
    // events table now holds the new attempt's fresh events at ids 5,6.
    jobRef.current = { id: 'j1', userId: 'u1', status: 'running', attempt: 1 };
    let polls = 0;
    listJobEventsMock.mockImplementation(async (_jobId: string, sinceId: number) => {
      polls += 1;
      // After the re-claim (jobRef attempt=2), serve only attempt-2 events; the reset must
      // have rewound the cursor to 0 so this returns them.
      if (jobRef.current?.attempt === 2) {
        return [
          { id: 5, type: 'tool_use', payload: { name: 'x' } },
          { id: 6, type: 'final', payload: { text: 'attempt2' } },
        ].filter((e) => e.id > sinceId);
      }
      return [];
    });

    const stream = streamTurnEvents({
      jobId: 'j1',
      initialStatus: 'running',
      initialAttempt: 1,
      sinceId: 2,
      signal: new AbortController().signal,
    });

    const { blocks, done } = collect(stream);

    // Tick 1: still attempt 1, no new events (just keeps polling).
    await vi.advanceTimersByTimeAsync(TURN_STREAM_POLL_MS);
    // Re-claim: attempt bumps to 2 and the turn finishes; the next poll detects the bump,
    // emits reset, rewinds the cursor, replays ids 5,6, then sends end and closes.
    jobRef.current = { id: 'j1', userId: 'u1', status: 'done', attempt: 2 };
    await vi.advanceTimersByTimeAsync(TURN_STREAM_POLL_MS);
    await done;

    const text = blocks.join('\n\n');
    // A reset control frame carrying the new attempt was emitted.
    expect(text).toContain(`data: ${JSON.stringify({ type: 'reset', payload: { attempt: 2 } })}`);
    // The new attempt's events replayed (cursor was rewound to 0): ids 5 and 6 appear.
    expect(blocks.some((b) => b.includes('id: 5'))).toBe(true);
    expect(blocks.some((b) => b.includes('id: 6'))).toBe(true);
    // Terminal end frame closed it.
    expect(text).toContain(`data: ${JSON.stringify({ type: 'end', payload: { status: 'done' } })}`);
    expect(polls).toBeGreaterThan(0);
  });

  it('does NOT reset when the attempt is unchanged (normal resume)', async () => {
    vi.useFakeTimers();
    jobRef.current = { id: 'j1', userId: 'u1', status: 'running', attempt: 1 };
    let served = false;
    listJobEventsMock.mockImplementation(async (_jobId: string, sinceId: number) => {
      // One new event on the first poll, then the turn finishes — attempt never changes.
      if (!served) {
        served = true;
        return [{ id: 3, type: 'final', payload: { text: 'ok' } }].filter((e) => e.id > sinceId);
      }
      return [];
    });
    const stream = streamTurnEvents({
      jobId: 'j1',
      initialStatus: 'running',
      initialAttempt: 1,
      sinceId: 2,
      signal: new AbortController().signal,
    });
    const { blocks, done } = collect(stream);
    // Tick 1: serves id 3 (attempt still 1). Tick 2: re-claim does NOT happen — same attempt,
    // turn finishes → end + close. No reset frame should ever appear.
    await vi.advanceTimersByTimeAsync(TURN_STREAM_POLL_MS);
    jobRef.current = { id: 'j1', userId: 'u1', status: 'done', attempt: 1 };
    await vi.advanceTimersByTimeAsync(TURN_STREAM_POLL_MS);
    await done;
    const text = blocks.join('\n\n');
    expect(text).not.toContain('"type":"reset"');
    expect(blocks.some((b) => b.includes('id: 3'))).toBe(true);
  });

  const activityBlocks = (blocks: string[]) => blocks.filter((b) => b.includes('"type":"activity"'));

  it('emits an activity control frame when activity_at changes, and none when unchanged', async () => {
    vi.useFakeTimers();
    // Open with no activity pulse yet (null) so the only frames come from the poll loop.
    jobRef.current = { id: 'j1', userId: 'u1', status: 'running', attempt: 1, activityAt: null };
    listJobEventsMock.mockResolvedValue([]);
    const stream = streamTurnEvents({
      jobId: 'j1',
      initialStatus: 'running',
      initialAttempt: 1,
      sinceId: 0,
      signal: new AbortController().signal,
    });
    const { blocks, done } = collect(stream);

    const t1 = new Date(Date.now());
    // Poll 1: a fresh pulse (thinking) → one activity frame carrying t1's ISO, no id: line.
    jobRef.current = { id: 'j1', userId: 'u1', status: 'running', attempt: 1, activityAt: t1, activityPhase: 'thinking' };
    await vi.advanceTimersByTimeAsync(TURN_STREAM_POLL_MS);
    expect(activityBlocks(blocks)).toHaveLength(1);
    expect(activityBlocks(blocks)[0]).toContain(
      JSON.stringify({ type: 'activity', payload: { phase: 'thinking', at: t1.toISOString() } }),
    );
    expect(activityBlocks(blocks)[0]?.startsWith('id:')).toBe(false);

    // Poll 2: same activityAt → no new activity frame.
    await vi.advanceTimersByTimeAsync(TURN_STREAM_POLL_MS);
    expect(activityBlocks(blocks)).toHaveLength(1);

    // Poll 3: a newer pulse (writing) → one more frame.
    const t2 = new Date(Date.now() + 5);
    jobRef.current = { id: 'j1', userId: 'u1', status: 'running', attempt: 1, activityAt: t2, activityPhase: 'writing' };
    await vi.advanceTimersByTimeAsync(TURN_STREAM_POLL_MS);
    expect(activityBlocks(blocks)).toHaveLength(2);
    expect(activityBlocks(blocks)[1]).toContain(
      JSON.stringify({ type: 'activity', payload: { phase: 'writing', at: t2.toISOString() } }),
    );

    // Finish the turn so the stream closes.
    jobRef.current = { id: 'j1', userId: 'u1', status: 'done', attempt: 1, activityAt: t2, activityPhase: 'writing' };
    await vi.advanceTimersByTimeAsync(TURN_STREAM_POLL_MS);
    await done;
  });

  it('emits an activity frame at stream open when the row activity is fresh (<10s)', async () => {
    vi.useFakeTimers();
    const at = new Date(Date.now() - 2_000); // 2s ago → within the freshness window
    jobRef.current = { id: 'j1', userId: 'u1', status: 'running', attempt: 1, activityAt: at, activityPhase: 'thinking' };
    listJobEventsMock.mockResolvedValue([]);
    const stream = streamTurnEvents({
      jobId: 'j1',
      initialStatus: 'running',
      initialAttempt: 1,
      sinceId: 0,
      signal: new AbortController().signal,
    });
    const { blocks } = collect(stream);
    await vi.advanceTimersByTimeAsync(0); // flush start()'s async open frames
    expect(activityBlocks(blocks)).toHaveLength(1);
    expect(activityBlocks(blocks)[0]).toContain(
      JSON.stringify({ type: 'activity', payload: { phase: 'thinking', at: at.toISOString() } }),
    );
  });

  it('does not emit at open when activity is stale (>=10s)', async () => {
    vi.useFakeTimers();
    const at = new Date(Date.now() - ACTIVITY_FRESH_MS - 1_000); // older than the window
    jobRef.current = { id: 'j1', userId: 'u1', status: 'running', attempt: 1, activityAt: at, activityPhase: 'writing' };
    listJobEventsMock.mockResolvedValue([]);
    const stream = streamTurnEvents({
      jobId: 'j1',
      initialStatus: 'running',
      initialAttempt: 1,
      sinceId: 0,
      signal: new AbortController().signal,
    });
    const { blocks } = collect(stream);
    await vi.advanceTimersByTimeAsync(0);
    expect(activityBlocks(blocks)).toHaveLength(0);
  });
});
