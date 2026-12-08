import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// --- mock the shared query pool (notifyTurnEnqueued) AND its per-connection checkout
// (startTurnListener's dedicated LISTEN connection). The listener client is an EventEmitter-
// like fake we can drive with a synthetic 'notification'. ---
type Handler = (...args: unknown[]) => void;

class FakeClient {
  query = vi.fn(async (_sql: string) => ({ rows: [] }));
  release = vi.fn();
  private handlers: Record<string, Handler[]> = {};
  on(event: string, fn: Handler) {
    (this.handlers[event] ??= []).push(fn);
    return this;
  }
  off(event: string, fn: Handler) {
    this.handlers[event] = (this.handlers[event] ?? []).filter((h) => h !== fn);
    return this;
  }
  emit(event: string, ...args: unknown[]) {
    for (const h of this.handlers[event] ?? []) h(...args);
  }
}

const poolQuery = vi.fn(async (_sql: string) => ({ rows: [] }));
const connectClients: FakeClient[] = [];
const connect = vi.fn(async () => {
  const c = new FakeClient();
  connectClients.push(c);
  return c;
});

vi.mock('@/server/db/client', () => ({
  pool: {
    query: (...a: [string]) => poolQuery(...a),
    connect: () => connect(),
  },
}));

import { notifyTurnEnqueued, startTurnListener } from '@/server/jobs/notify';

beforeEach(() => {
  poolQuery.mockReset();
  poolQuery.mockResolvedValue({ rows: [] });
  connect.mockClear();
  connectClients.length = 0;
});

describe('notifyTurnEnqueued', () => {
  it('issues pg_notify on the turn_enqueued channel', async () => {
    await notifyTurnEnqueued();
    expect(poolQuery).toHaveBeenCalledOnce();
    const sql = poolQuery.mock.calls[0]![0] as string;
    expect(sql).toContain('pg_notify');
    expect(sql).toContain('turn_enqueued');
  });

  it('swallows a query error (best-effort — the 2s poll is the floor)', async () => {
    poolQuery.mockRejectedValueOnce(new Error('db down'));
    await expect(notifyTurnEnqueued()).resolves.toBeUndefined();
  });
});

describe('startTurnListener', () => {
  it('checks out a dedicated connection and runs LISTEN turn_enqueued', async () => {
    const onNotify = vi.fn();
    const handle = startTurnListener(onNotify);
    // The LISTEN is issued asynchronously after the connect resolves.
    await vi.waitFor(() => {
      expect(connect).toHaveBeenCalledOnce();
      const client = connectClients[0]!;
      const listened = client.query.mock.calls.some((c) => String(c[0]).includes('LISTEN turn_enqueued'));
      expect(listened).toBe(true);
    });
    await handle.stop();
  });

  it('calls onNotify when the client emits a notification', async () => {
    const onNotify = vi.fn();
    const handle = startTurnListener(onNotify);
    await vi.waitFor(() => expect(connectClients[0]).toBeDefined());
    const client = connectClients[0]!;
    client.emit('notification', { channel: 'turn_enqueued', payload: '' });
    expect(onNotify).toHaveBeenCalledOnce();
    await handle.stop();
  });

  it('stop() UNLISTENs and releases the connection', async () => {
    const onNotify = vi.fn();
    const handle = startTurnListener(onNotify);
    await vi.waitFor(() => expect(connectClients[0]).toBeDefined());
    const client = connectClients[0]!;
    await handle.stop();
    const unlistened = client.query.mock.calls.some((c) => String(c[0]).includes('UNLISTEN'));
    expect(unlistened).toBe(true);
    expect(client.release).toHaveBeenCalled();
  });

  it('does not crash when the initial connect rejects (poll remains the floor)', async () => {
    connect.mockRejectedValueOnce(new Error('pool exhausted'));
    const onNotify = vi.fn();
    const handle = startTurnListener(onNotify);
    // No throw out of startTurnListener; stop() is still safe to call.
    await vi.waitFor(() => expect(connect).toHaveBeenCalled());
    await expect(handle.stop()).resolves.toBeUndefined();
  });

  it('does not invoke onNotify after stop() (no late wakes)', async () => {
    const onNotify = vi.fn();
    const handle = startTurnListener(onNotify);
    await vi.waitFor(() => expect(connectClients[0]).toBeDefined());
    const client = connectClients[0]!;
    await handle.stop();
    // A stray notification after stop must not wake the runner.
    client.emit('notification', { channel: 'turn_enqueued', payload: '' });
    expect(onNotify).not.toHaveBeenCalled();
  });
});

describe('startTurnListener — reconnect robustness', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reconnects (a fresh LISTEN connection) after the live connection emits 'end'", async () => {
    const onNotify = vi.fn();
    const handle = startTurnListener(onNotify);
    await vi.waitFor(() => expect(connectClients).toHaveLength(1));
    const first = connectClients[0]!;
    // The live connection drops.
    first.emit('end');
    // The reconnect is backed off (2s); advancing the wall-clock fires it.
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(connectClients).toHaveLength(2));
    const second = connectClients[1]!;
    // The new connection LISTENs again and the dropped one was released.
    expect(second.query.mock.calls.some((c) => String(c[0]).includes('LISTEN turn_enqueued'))).toBe(true);
    expect(first.release).toHaveBeenCalled();
    // Notifications on the NEW connection still wake the runner.
    second.emit('notification', { channel: 'turn_enqueued', payload: '' });
    expect(onNotify).toHaveBeenCalledOnce();
    await handle.stop();
  });

  it("a late 'error' from a SUPERSEDED connection does NOT spawn a redundant reconnect or orphan the live one", async () => {
    const onNotify = vi.fn();
    const handle = startTurnListener(onNotify);
    await vi.waitFor(() => expect(connectClients).toHaveLength(1));
    const first = connectClients[0]!;
    first.emit('end'); // drop #1
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(connectClients).toHaveLength(2));
    const second = connectClients[1]!; // the live connection now

    // The old (superseded) connection fires a trailing 'error' AFTER the reconnect.
    first.emit('error', new Error('late error on dead conn'));
    // No new connection is checked out (the guarded onDrop ignores the stale client) — and
    // even after a full backoff window, the live `second` connection is untouched.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(connectClients).toHaveLength(2);
    expect(second.release).not.toHaveBeenCalled();
    // The live connection still works.
    second.emit('notification', { channel: 'turn_enqueued', payload: '' });
    expect(onNotify).toHaveBeenCalledOnce();
    await handle.stop();
  });

  it('reconnects after a failed initial connect (does not give up)', async () => {
    connect.mockRejectedValueOnce(new Error('pool exhausted'));
    const onNotify = vi.fn();
    const handle = startTurnListener(onNotify);
    // First connect rejected; the backoff timer fires a retry that succeeds.
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(connectClients).toHaveLength(1));
    expect(connectClients[0]!.query.mock.calls.some((c) => String(c[0]).includes('LISTEN'))).toBe(true);
    await handle.stop();
  });
});
