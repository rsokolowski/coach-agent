import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

// send() acks with JSON {turnId} and the client tails the turn stream. Keep applyEvent +
// turnEventToServerEvent real (the live transcript is built from the mapped turn events);
// control only sendChat so we can return each ack shape, and stub global fetch for the turn
// stream (/api/turns/{id}/stream) the Phase-1 reader opens.
const { sendChatMock } = vi.hoisted(() => ({ sendChatMock: vi.fn() }));
vi.mock('@/ui/chat/chatClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/ui/chat/chatClient')>()),
  sendChat: (...a: unknown[]) => sendChatMock(...a),
}));

import { useChatStream } from '@/ui/chat/useChatStream';
import type { ChatItem } from '@/ui/chat/chatClient';

// A turn-stream SSE body: id-tagged event frames, then a terminal `end` control frame so the
// resumable reader resolves onTerminal (without it the reader would reconnect forever).
function turnStreamResponse(events: { id: number; type: string; payload: unknown }[]): Response {
  const enc = new TextEncoder();
  const frames =
    events.map((e) => `id: ${e.id}\ndata: ${JSON.stringify(e)}\n\n`).join('') +
    `data: ${JSON.stringify({ type: 'end', payload: { status: 'done' } })}\n\n`;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode(frames));
      c.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function stubTurnFetch(events: { id: number; type: string; payload: unknown }[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (typeof url === 'string' && url.includes('/api/turns/')) return turnStreamResponse(events);
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
}

// A turn-stream body built from raw SSE frame strings (so a test can interleave a `reset`
// control frame between event frames), terminated by an `end` so onTerminal resolves.
function stubTurnFetchRaw(frames: string[]) {
  const enc = new TextEncoder();
  const body =
    frames.join('') + `data: ${JSON.stringify({ type: 'end', payload: { status: 'done' } })}\n\n`;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (typeof url !== 'string' || !url.includes('/api/turns/')) throw new Error(`unexpected fetch ${url}`);
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode(body));
          c.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }),
  );
}
const evFrame = (id: number, payload: Record<string, unknown>) =>
  `id: ${id}\ndata: ${JSON.stringify({ id, type: payload.type, payload })}\n\n`;
const ctlFrame = (type: string, payload: Record<string, unknown>) =>
  `data: ${JSON.stringify({ type, payload })}\n\n`;

// A turn-stream body that enqueues `firstFrames` immediately, then (after a controllable
// `release` promise resolves) the trailing frames + the terminal `end`. Models the real
// server gap (turn-stream.ts polls job status on a 1s cadence): the enriched `final` lands a
// poll BEFORE the terminal `end` frame. Lets a test assert what settles on `final` alone,
// while the terminal is still pending.
function stubTurnFetchGapped(firstFrames: string[], release: Promise<void>, restFrames: string[]) {
  const enc = new TextEncoder();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (typeof url !== 'string' || !url.includes('/api/turns/')) throw new Error(`unexpected fetch ${url}`);
      const stream = new ReadableStream<Uint8Array>({
        async start(c) {
          c.enqueue(enc.encode(firstFrames.join('')));
          await release;
          c.enqueue(
            enc.encode(
              restFrames.join('') + `data: ${JSON.stringify({ type: 'end', payload: { status: 'done' } })}\n\n`,
            ),
          );
          c.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }),
  );
}

describe('useChatStream — durable turn (ack {turnId} → resumable stream)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    sendChatMock.mockReset();
  });

  it('tails the turn stream: chips live + reply at final, unknown frames skipped', async () => {
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 'turn-1' });
    stubTurnFetch([
      // An unrecognized frame type the mapper must skip (default → null) rather than render or
      // crash — the loop emits only tool_use/tool_result/final/error (reply-at-final, no deltas).
      { id: 1, type: 'unknown_meta', payload: { type: 'unknown_meta', text: 'myśli...' } },
      { id: 2, type: 'tool_use', payload: { type: 'tool_use', toolUseId: 't1', name: 'get_plan_item', input: {} } },
      { id: 3, type: 'tool_result', payload: { type: 'tool_result', toolUseId: 't1', name: 'get_plan_item', result: {} } },
      { id: 4, type: 'final', payload: { type: 'final', text: 'Twój plan na dziś.', cta: 'enable_notifications' } },
    ]);

    const { result } = renderHook(() => useChatStream([] as ChatItem[]));
    await act(async () => {
      await result.current.send('jaki mam plan');
    });
    await waitFor(() => expect(result.current.busy).toBe(false));

    // [0] user, [1] assistant.
    const assistant = result.current.items[1] as Extract<ChatItem, { kind: 'assistant' }>;
    expect(assistant.kind).toBe('assistant');
    // Reply landed only on final; the unknown frame's text was never painted in.
    expect(assistant.text).toBe('Twój plan na dziś.');
    expect(assistant.text).not.toContain('myśli');
    // Chips are a transient wait affordance: cleared when the reply lands, matching history.
    expect(assistant.toolChips).toEqual([]);
    // The enriched final's cta rode onto the bubble.
    expect(assistant.cta).toBe('enable_notifications');
    // The live bubble is tagged with the turn id for history reconciliation.
    expect(assistant.turnId).toBe('turn-1');
  });

  it('on a mid-stream attempt reset: clears the prior attempt render and shows only attempt 2 (Md3)', async () => {
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 'turn-1' });
    // Attempt 1 paints a tool chip and a final; then a re-claim sends `reset{attempt:2}` and
    // attempt 2 re-runs with its own chip + a different final. The live bubble must reflect
    // ONLY attempt 2 (no stacked chips, no stale reply).
    stubTurnFetchRaw([
      ctlFrame('hello', { jobId: 'turn-1', status: 'running', attempt: 1 }),
      evFrame(1, { type: 'tool_use', toolUseId: 't1', name: 'old_tool', input: {} }),
      evFrame(2, { type: 'tool_result', toolUseId: 't1', name: 'old_tool', result: {} }),
      evFrame(3, { type: 'final', text: 'Stara odpowiedź (attempt 1).' }),
      ctlFrame('reset', { attempt: 2 }),
      evFrame(1, { type: 'tool_use', toolUseId: 't2', name: 'new_tool', input: {} }),
      evFrame(2, { type: 'tool_result', toolUseId: 't2', name: 'new_tool', result: {} }),
      evFrame(3, { type: 'final', text: 'Nowa odpowiedź (attempt 2).' }),
    ]);

    const { result } = renderHook(() => useChatStream([] as ChatItem[]));
    await act(async () => {
      await result.current.send('cześć');
    });
    await waitFor(() => expect(result.current.busy).toBe(false));

    const assistant = result.current.items[1] as Extract<ChatItem, { kind: 'assistant' }>;
    expect(assistant.kind).toBe('assistant');
    // Only attempt 2's reply — the stale attempt-1 text is gone.
    expect(assistant.text).toBe('Nowa odpowiedź (attempt 2).');
    expect(assistant.text).not.toContain('attempt 1');
    // Attempt 2's final cleared the chips (transient wait affordance); nothing stacked
    // across attempts survives into the settled bubble.
    expect(assistant.toolChips).toEqual([]);
    // The turn id tag is preserved across the reset (same durable turn).
    expect(assistant.turnId).toBe('turn-1');
  });

  it('reconciles by turn_id: a persisted row for the live turn is NOT rendered twice', async () => {
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 'turn-1' });
    stubTurnFetch([
      { id: 1, type: 'final', payload: { type: 'final', text: 'Odpowiedź.' } },
    ]);

    const { result } = renderHook(() => useChatStream([] as ChatItem[]));
    await act(async () => {
      await result.current.send('cześć');
    });
    await waitFor(() => expect(result.current.busy).toBe(false));

    // Simulate a history refresh delivering the persisted assistant row for this turn.
    const persisted: ChatItem[] = [
      { kind: 'assistant', text: 'Odpowiedź.', toolChips: [], turnId: 'turn-1' },
      { kind: 'assistant', text: 'Inny wątek.', toolChips: [], turnId: 'turn-2' },
    ];
    const reconciled = result.current.reconcileWithLiveTurns(persisted);
    // turn-1 is live → dropped; turn-2 (not live) → kept.
    expect(reconciled).toHaveLength(1);
    expect((reconciled[0] as Extract<ChatItem, { kind: 'assistant' }>).turnId).toBe('turn-2');
  });

  it('reconciles a proactive row carrying a live turn_id (no double-render); passes others through', async () => {
    // The full live path: an ack establishes turn-1 as live, then the proactive poller delivers
    // rows. A proactive row authored by that still-live turn (close_day onto the unified turn,
    // same turn_id) must reconcile against the live bubble instead of rendering a second time;
    // a row with a non-matching/absent turnId renders normally. This exercises the
    // fetchNewProactive → appendProactive → flushProactive → reconcileWithLiveTurns chain that the
    // D2 fix wired up (forwarding m.turnId from the proactive response).
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 'turn-1' });
    stubTurnFetch([{ id: 1, type: 'final', payload: { type: 'final', text: 'Odpowiedź na żywo.' } }]);

    const { result } = renderHook(() => useChatStream([] as ChatItem[]));
    await act(async () => {
      await result.current.send('cześć');
    });
    await waitFor(() => expect(result.current.busy).toBe(false));
    // [0] user, [1] the live assistant bubble tagged with turn-1.
    expect(result.current.items).toHaveLength(2);

    act(() => {
      result.current.appendProactive([
        // Authored by the live turn-1 → must be deduped (NOT appended as a 3rd item).
        { content: 'Duplikat tej samej tury.', createdAt: '2026-06-12T10:00:00.000Z', turnId: 'turn-1' },
        // A different turn → passes through and renders.
        { content: 'Inna tura.', createdAt: '2026-06-12T10:01:00.000Z', turnId: 'turn-2' },
        // No turnId (today's proactive close_day output) → always passes through.
        { content: 'Bez tury.', createdAt: '2026-06-12T10:02:00.000Z' },
      ]);
    });

    // turn-1's duplicate dropped; the other two appended → 4 items total.
    expect(result.current.items).toHaveLength(4);
    const texts = result.current.items.map((it) =>
      it.kind === 'assistant' ? it.text : it.kind === 'user' ? it.text : '',
    );
    expect(texts).not.toContain('Duplikat tej samej tury.');
    expect(texts).toContain('Inna tura.');
    expect(texts).toContain('Bez tury.');
  });

  it('renders a budget-reject message as the coach reply', async () => {
    sendChatMock.mockResolvedValue({
      kind: 'rejected-budget',
      message: 'Na dziś koniec budżetu — wróćmy jutro.',
    });
    const { result } = renderHook(() => useChatStream([] as ChatItem[]));
    await act(async () => {
      await result.current.send('jeszcze jedno');
    });
    await waitFor(() => expect(result.current.busy).toBe(false));

    const assistant = result.current.items[1] as Extract<ChatItem, { kind: 'assistant' }>;
    expect(assistant.kind).toBe('assistant');
    expect(assistant.text).toBe('Na dziś koniec budżetu — wróćmy jutro.');
    expect(result.current.busyRejected).toBe(false);
  });

  it('does not crash on a 409 busy reject; flags busyRejected and drops the empty bubble', async () => {
    sendChatMock.mockResolvedValue({ kind: 'rejected-busy' });
    const { result } = renderHook(() => useChatStream([] as ChatItem[]));
    await act(async () => {
      await result.current.send('cześć');
    });
    await waitFor(() => expect(result.current.busy).toBe(false));

    expect(result.current.busyRejected).toBe(true);
    // The empty placeholder assistant bubble was dropped; only the user message remains.
    expect(result.current.items).toHaveLength(1);
    expect(result.current.items[0]!.kind).toBe('user');
  });

  it('send() resolves "rejected" on a busy reject (so the composer can restore the text)', async () => {
    sendChatMock.mockResolvedValue({ kind: 'rejected-busy' });
    const { result } = renderHook(() => useChatStream([] as ChatItem[]));
    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.send('zachowaj ten tekst');
    });
    expect(outcome).toBe('rejected');
  });

  it('send() resolves "sent" on a budget reject (text was consumed, message rendered)', async () => {
    sendChatMock.mockResolvedValue({
      kind: 'rejected-budget',
      message: 'Koniec budżetu.',
    });
    const { result } = renderHook(() => useChatStream([] as ChatItem[]));
    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.send('jeszcze raz');
    });
    expect(outcome).toBe('sent');
  });

  it('durableTurnActive tracks the live turn; forceSettleTurn unlocks a stuck turn', async () => {
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 'turn-stuck' });
    // A turn stream that NEVER sends a terminal frame (no `end`): the resumable reader would
    // keep busy=true forever. The poll backstop must be able to settle it.
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>(() => {
            /* never resolves — the stream hangs */
          }),
      ),
    );

    const { result } = renderHook(() => useChatStream([] as ChatItem[]));
    await act(async () => {
      await result.current.send('utknięta tura');
    });
    // The ack landed and the durable turn is active; busy is still true (no terminal).
    expect(result.current.durableTurnActive).toBe(true);
    expect(result.current.busy).toBe(true);

    // The running-jobs poll reports the chat_turn is gone → ChatPanel calls forceSettleTurn.
    act(() => {
      result.current.forceSettleTurn();
    });
    await waitFor(() => expect(result.current.busy).toBe(false));
    expect(result.current.durableTurnActive).toBe(false);
  });

  it('unlocks the composer on the `final` event — before the trailing terminal frame (settle-gap fix)', async () => {
    // The real server delivers the enriched `final` a poll BEFORE the terminal `end` (status
    // flips after the final event is appended; the stream polls on a 1s cadence). A form-submit
    // or second send fired the instant the reply renders must NOT be discarded — so `busy` must
    // clear on `final`, not wait for `end`. Reproduces the e2e form-path failure.
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 'turn-1' });
    let releaseTerminal!: () => void;
    const gate = new Promise<void>((res) => {
      releaseTerminal = res;
    });
    stubTurnFetchGapped(
      [
        ctlFrame('hello', { jobId: 'turn-1', status: 'running', attempt: 1 }),
        evFrame(1, { type: 'final', text: 'Odpowiedź z formularzem.' }),
      ],
      gate,
      [],
    );

    const { result } = renderHook(() => useChatStream([] as ChatItem[]));
    await act(async () => {
      await result.current.send('pokaz formularz');
    });

    // The `final` landed but the terminal `end` is still gated → busy must already be false so
    // the composer (and the form's submit guard) is unlocked in the gap.
    await waitFor(() => expect(result.current.busy).toBe(false));
    // The reply rendered from `final`.
    const assistant = result.current.items[1] as Extract<ChatItem, { kind: 'assistant' }>;
    expect(assistant.text).toBe('Odpowiedź z formularzem.');
    // The durable turn is still being tailed until the terminal arrives (stream not torn down).
    expect(result.current.durableTurnActive).toBe(true);

    // Releasing the terminal must not flip busy back on or break anything.
    await act(async () => {
      releaseTerminal();
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.durableTurnActive).toBe(false));
    expect(result.current.busy).toBe(false);
  });

  it('forceSettleTurn is a no-op when no turn is active', () => {
    const { result } = renderHook(() => useChatStream([] as ChatItem[]));
    expect(result.current.busy).toBe(false);
    act(() => {
      result.current.forceSettleTurn();
    });
    expect(result.current.busy).toBe(false);
    expect(result.current.durableTurnActive).toBe(false);
  });
});
