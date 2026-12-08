import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  applyEvent,
  sendChat,
  ackReconcile,
  turnEventToServerEvent,
  CHAT_STREAM_ERROR_TEXT,
  type ChatItem,
} from '@/ui/chat/chatClient';
import type { TurnEvent } from '@/ui/turns/turnStream';

describe('applyEvent', () => {
  const base: ChatItem[] = [
    { kind: 'user', text: 'hej' },
    { kind: 'assistant', text: '', toolChips: [] },
  ];

  it('appends a tool chip on tool_use without sealing any reasoning', () => {
    const used = applyEvent(base, {
      type: 'tool_use', toolUseId: 't1', name: 'get_plan_item', input: {},
    });
    expect(used[1]).toMatchObject({ toolChips: [{ name: 'get_plan_item' }] });
    expect('reasoning' in (used[1] as object)).toBe(false);
  });

  it('settles the last chip on tool_result without surfacing any status/summary', () => {
    const used = applyEvent(base, {
      type: 'tool_use', toolUseId: 't1', name: 'echo', input: {},
    });
    const done = applyEvent(used, {
      type: 'tool_result', toolUseId: 't1', name: 'echo', result: {},
    });
    const chip = (done[1] as Extract<ChatItem, { kind: 'assistant' }>).toolChips[0]!;
    expect(chip).toEqual({ name: 'echo', settled: true });
    expect('summary' in chip).toBe(false);
    expect('status' in chip).toBe(false);
  });

  it('settles the last chip identically on an error tool_result (failure never surfaced)', () => {
    const used = applyEvent(base, {
      type: 'tool_use', toolUseId: 't1', name: 'update_plan', input: {},
    });
    const hard = applyEvent(used, {
      type: 'tool_result', toolUseId: 't1', name: 'update_plan', result: { error: 'boom' },
    });
    const soft = applyEvent(used, {
      type: 'tool_result', toolUseId: 't1', name: 'update_plan', result: { error: 'boom' },
    });
    expect((hard[1] as Extract<ChatItem, { kind: 'assistant' }>).toolChips).toEqual([
      { name: 'update_plan', settled: true },
    ]);
    expect((soft[1] as Extract<ChatItem, { kind: 'assistant' }>).toolChips).toEqual([
      { name: 'update_plan', settled: true },
    ]);
  });

  it('reuses the chip and re-runs it when the same tool fires consecutively', () => {
    let items = applyEvent(base, { type: 'tool_use', toolUseId: 't1', name: 'set_plan_day', input: {} });
    items = applyEvent(items, { type: 'tool_result', toolUseId: 't1', name: 'set_plan_day', result: {} });
    // A second consecutive set_plan_day reuses the same chip and clears its settled flag (re-runs).
    items = applyEvent(items, { type: 'tool_use', toolUseId: 't2', name: 'set_plan_day', input: {} });
    expect((items[1] as Extract<ChatItem, { kind: 'assistant' }>).toolChips).toEqual([
      { name: 'set_plan_day' },
    ]);
  });

  it('collapses only consecutive repeats: A,A,B,A -> A,B,A', () => {
    let items = base;
    for (const name of ['A', 'A', 'B', 'A']) {
      items = applyEvent(items, { type: 'tool_use', toolUseId: name, name, input: {} });
    }
    expect((items[1] as Extract<ChatItem, { kind: 'assistant' }>).toolChips).toEqual([
      { name: 'A' },
      { name: 'B' },
      { name: 'A' },
    ]);
  });

  it('sets text/form/citations/videos on final and clears the chips', () => {
    const withChip = applyEvent(base, { type: 'tool_use', toolUseId: 't1', name: 'echo', input: {} });
    const out = applyEvent(withChip, {
      type: 'final',
      text: 'Gotowe',
      form: { questions: [] },
      citations: undefined,
      videos: undefined,
    });
    expect(out[1]).toMatchObject({ text: 'Gotowe', form: { questions: [] } });
    // Chips are a transient wait affordance — the settled bubble matches a reloaded history row.
    expect((out[1] as Extract<ChatItem, { kind: 'assistant' }>).toolChips).toEqual([]);
  });

  it('clears the chips on an in-band error event', () => {
    const withChip = applyEvent(base, { type: 'tool_use', toolUseId: 't1', name: 'echo', input: {} });
    const out = applyEvent(withChip, { type: 'error', error: 'boom' });
    expect((out[1] as Extract<ChatItem, { kind: 'assistant' }>).toolChips).toEqual([]);
  });

  it('shows a friendly message (never the raw technical error) on an in-band error event', () => {
    const out = applyEvent(base, { type: 'error', error: '429 Provider returned error' });
    const text = (out[1] as Extract<ChatItem, { kind: 'assistant' }>).text;
    expect(text).toBe(CHAT_STREAM_ERROR_TEXT);
    expect(text).not.toContain('429');
    expect(text).not.toContain('błąd:');
  });

  it('appends the friendly message after existing text on an in-band error event', () => {
    const answered = applyEvent(base, { type: 'final', text: 'Twój plan to...' });
    const out = applyEvent(answered, { type: 'error', error: 'serwer padł' });
    expect((out[1] as { text: string }).text).toBe(`Twój plan to...\n\n${CHAT_STREAM_ERROR_TEXT}`);
  });

  it('is a no-op when the last item is not an assistant', () => {
    const items: ChatItem[] = [{ kind: 'user', text: 'hej' }];
    expect(applyEvent(items, { type: 'tool_use', toolUseId: 't1', name: 'echo', input: {} })).toEqual(items);
  });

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

  it('clears activity on error (no live pulse behind the error note)', () => {
    let items: ChatItem[] = [
      { kind: 'user', text: 'hej' },
      { kind: 'assistant', text: '', toolChips: [] },
    ];
    items = applyEvent(items, { type: 'activity', phase: 'writing' });
    expect((items[1] as Extract<ChatItem, { kind: 'assistant' }>).activity?.phase).toBe('writing');
    items = applyEvent(items, { type: 'error', error: 'boom' });
    expect((items[1] as Extract<ChatItem, { kind: 'assistant' }>).activity).toBeUndefined();
  });
});

describe('sendChat (response-shape branch)', () => {
  afterEach(() => vi.unstubAllGlobals());

  function jsonResponse(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  it('returns a turn ack on JSON {turnId}', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(200, { turnId: 'turn-1' })));
    const result = await sendChat({ message: 'x' });
    expect(result).toEqual({ kind: 'turn', turnId: 'turn-1' });
  });

  it('returns a budget reject on JSON {rejected:"budget", message}', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(200, { rejected: 'budget', message: 'Limit na dziś.' })),
    );
    const result = await sendChat({ message: 'x' });
    expect(result).toEqual({ kind: 'rejected-budget', message: 'Limit na dziś.' });
  });

  it('returns a busy reject on a 409 JSON {rejected:"busy"}', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(409, { rejected: 'busy' })));
    const result = await sendChat({ message: 'x' });
    expect(result).toEqual({ kind: 'rejected-busy' });
  });

  it('throws on a non-JSON response (the route always returns JSON)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Bad request', { status: 400, headers: { 'Content-Type': 'text/plain' } })),
    );
    await expect(sendChat({ message: 'x' })).rejects.toThrow('400');
  });

  // §16 m7: the idempotency key + one network-error retry.
  it('sends a requestId on the POST body', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { turnId: 'turn-1' }));
    vi.stubGlobal('fetch', fetchMock);
    await sendChat({ message: 'x' });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const sent = JSON.parse(init.body as string) as { requestId?: string };
    expect(typeof sent.requestId).toBe('string');
    expect(sent.requestId!.length).toBeGreaterThan(0);
  });

  it('retries ONCE with the SAME requestId on a network error (the lost-ack case)', async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('Failed to fetch'); // network drop, no response
      return jsonResponse(200, { turnId: 'turn-1' });
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await sendChat({ message: 'x' });
    expect(result).toEqual({ kind: 'turn', turnId: 'turn-1' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The retry MUST carry the same requestId so the ack re-attaches instead of 409ing.
    const first = JSON.parse(
      (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    ) as { requestId?: string };
    const second = JSON.parse(
      (fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body as string,
    ) as { requestId?: string };
    expect(first.requestId).toBeTruthy();
    expect(second.requestId).toBe(first.requestId);
  });

  it('does NOT retry more than once — a second network error propagates', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(sendChat({ message: 'x' })).rejects.toThrow('Failed to fetch');
    expect(fetchMock).toHaveBeenCalledTimes(2); // one original + one retry, then it gives up
  });

  it('does NOT retry on an HTTP error response (only a network rejection is retried)', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(409, { rejected: 'busy' }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await sendChat({ message: 'x' });
    expect(result).toEqual({ kind: 'rejected-busy' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('ackReconcile (durable comeback ack)', () => {
  afterEach(() => vi.unstubAllGlobals());

  function jsonResponse(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }

  it('POSTs /api/chat/reconcile with the resume flag and returns { turnId }', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { turnId: 'cb-1' }));
    vi.stubGlobal('fetch', fetchMock);
    const out = await ackReconcile(true);
    expect(out).toEqual({ turnId: 'cb-1' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/chat/reconcile');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ resume: true });
  });

  it('returns { skipped: true } when the server skips', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(200, { skipped: true })));
    expect(await ackReconcile(false)).toEqual({ skipped: true });
  });

  it('returns { skipped: true } on a non-OK response (banner is a no-op on failure)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(500, {})));
    expect(await ackReconcile(false)).toEqual({ skipped: true });
  });
});

describe('turnEventToServerEvent', () => {
  const ev = (type: string, payload: unknown): TurnEvent => ({ id: 1, type, payload });

  it('maps a tool_use payload', () => {
    const out = turnEventToServerEvent(
      ev('tool_use', { type: 'tool_use', toolUseId: 't1', name: 'get_plan_item', input: { a: 1 } }),
    );
    expect(out).toEqual({ type: 'tool_use', toolUseId: 't1', name: 'get_plan_item', input: { a: 1 } });
  });

  it('maps a tool_result payload, dropping the wire-only transient flag', () => {
    const out = turnEventToServerEvent(
      ev('tool_result', { type: 'tool_result', toolUseId: 't1', name: 'x', result: { error: 'e' }, transient: true }),
    );
    expect(out).toEqual({ type: 'tool_result', toolUseId: 't1', name: 'x', result: { error: 'e' } });
  });

  it('maps an enriched final payload (text + form + cta)', () => {
    const out = turnEventToServerEvent(
      ev('final', { type: 'final', text: 'Gotowe', form: { questions: [] }, cta: 'enable_notifications' }),
    );
    expect(out).toMatchObject({ type: 'final', text: 'Gotowe', form: { questions: [] }, cta: 'enable_notifications' });
  });

  it('maps an error payload', () => {
    const out = turnEventToServerEvent(ev('error', { type: 'error', error: 'boom' }));
    expect(out).toEqual({ type: 'error', error: 'boom' });
  });

  it('skips an unknown/garbled payload', () => {
    expect(turnEventToServerEvent(ev('weird', 42))).toBeNull();
    expect(turnEventToServerEvent(ev('weird', { type: 'weird' }))).toBeNull();
  });
});
