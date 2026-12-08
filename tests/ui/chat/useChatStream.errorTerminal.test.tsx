import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

// F1 — error-terminal UX. On the DURABLE_CHAT_TURNS (ON) path, when the turn stream ends
// `failed`/`timeout`/`error` (NOT `done`) there is NO coach-voice assistant row (a hard
// failure isn't a real reply). The hook must surface a terminal-failed turn (no reply bubble
// content, a retry affordance that restores the original user message) and unlock the composer
// immediately. A `done` terminal is unchanged (the reply renders from the enriched final).
const { sendChatMock } = vi.hoisted(() => ({ sendChatMock: vi.fn() }));
vi.mock('@/ui/chat/chatClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/ui/chat/chatClient')>()),
  sendChat: (...a: unknown[]) => sendChatMock(...a),
}));

import { useChatStream } from '@/ui/chat/useChatStream';
import type { ChatItem } from '@/ui/chat/chatClient';

// A turn-stream SSE body terminated with a chosen terminal control frame. `failed`/`done`
// ride an `end{status}` frame; `timeout`/`error` are their own control frames.
function turnStreamWithTerminal(
  events: { id: number; type: string; payload: unknown }[],
  terminal: 'done' | 'failed' | 'timeout' | 'error',
): Response {
  const enc = new TextEncoder();
  const terminalFrame =
    terminal === 'done' || terminal === 'failed'
      ? `data: ${JSON.stringify({ type: 'end', payload: { status: terminal } })}\n\n`
      : `data: ${JSON.stringify({ type: terminal, payload: {} })}\n\n`;
  const frames =
    events.map((e) => `id: ${e.id}\ndata: ${JSON.stringify(e)}\n\n`).join('') + terminalFrame;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode(frames));
      c.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function stubTurnFetch(
  events: { id: number; type: string; payload: unknown }[],
  terminal: 'done' | 'failed' | 'timeout' | 'error',
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (typeof url === 'string' && url.includes('/api/turns/'))
        return turnStreamWithTerminal(events, terminal);
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
}

describe('useChatStream — durable turn error-terminal (F1)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    sendChatMock.mockReset();
  });

  for (const terminal of ['failed', 'timeout', 'error'] as const) {
    it(`a ${terminal} terminal → no reply bubble, turn marked failed, composer unlocked`, async () => {
      sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 'turn-1' });
      // The runner persisted no coach reply (a hard failure has no assistant row); the stream
      // carries only tool chips before the failed terminal.
      stubTurnFetch(
        [
          { id: 1, type: 'tool_use', payload: { type: 'tool_use', toolUseId: 't1', name: 'get_plan_item', input: {} } },
        ],
        terminal,
      );

      const { result } = renderHook(() => useChatStream([] as ChatItem[]));
      await act(async () => {
        await result.current.send('jaki mam plan');
      });
      await waitFor(() => expect(result.current.busy).toBe(false));

      // [0] user, [1] the failed assistant turn (NOT a coach reply).
      const assistant = result.current.items[1] as Extract<ChatItem, { kind: 'assistant' }>;
      expect(assistant.kind).toBe('assistant');
      // No coach reply text was painted in (the failure isn't a real reply).
      expect(assistant.text).toBe('');
      // The turn is flagged failed so the thread renders the error notice + retry affordance.
      expect(assistant.failed).toBe(true);
      // The original user message is carried for the retry-restores-text mechanism.
      expect(assistant.failedMessage).toBe('jaki mam plan');
      // The composer is unlocked immediately on the failed terminal (the fast path, not the poll).
      expect(result.current.busy).toBe(false);
      expect(result.current.durableTurnActive).toBe(false);
    });
  }

  it('retryFailedTurn returns the original message and drops the failed bubble', async () => {
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 'turn-1' });
    stubTurnFetch([], 'failed');

    const { result } = renderHook(() => useChatStream([] as ChatItem[]));
    await act(async () => {
      await result.current.send('zachowaj ten tekst');
    });
    await waitFor(() => expect(result.current.busy).toBe(false));
    expect(result.current.items).toHaveLength(2);

    let restored: string | null = null;
    act(() => {
      restored = result.current.retryFailedTurn();
    });
    // The exact original text is returned for the composer to restore.
    expect(restored).toBe('zachowaj ten tekst');
    // The failed assistant bubble is removed (the user re-sends from the composer); the user
    // message stays.
    expect(result.current.items).toHaveLength(1);
    expect(result.current.items[0]!.kind).toBe('user');
  });

  it('forceSettleTurn (stuck-turn backstop) marks the bubble failed with the retry affordance', async () => {
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 'turn-stuck' });
    // A turn stream that NEVER terminates: only the poll backstop (forceSettleTurn) can settle it.
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>(() => {
            /* hangs */
          }),
      ),
    );

    const { result } = renderHook(() => useChatStream([] as ChatItem[]));
    await act(async () => {
      await result.current.send('utknięta tura');
    });
    expect(result.current.busy).toBe(true);

    act(() => {
      result.current.forceSettleTurn();
    });
    await waitFor(() => expect(result.current.busy).toBe(false));

    // The stuck turn settled by the backstop is a failure from the user's view: the bubble is
    // flagged failed + carries the original message so the retry affordance engages.
    const assistant = result.current.items[1] as Extract<ChatItem, { kind: 'assistant' }>;
    expect(assistant.failed).toBe(true);
    expect(assistant.failedMessage).toBe('utknięta tura');
    expect(result.current.durableTurnActive).toBe(false);
  });

  // Regression (prod incident): the running-jobs poll backstop (forceSettleTurn) could fire AFTER
  // the stream delivered a `final` but BEFORE its trailing terminal frame arrived — and it blanked
  // the already-rendered reply into a spurious "something went wrong" + retry. A turn whose reply
  // landed must survive the backstop: clean up, never mark failed.
  it('forceSettleTurn after a final rendered preserves the reply (no spurious failure)', async () => {
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 'turn-final' });
    const enc = new TextEncoder();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (typeof url === 'string' && url.includes('/api/turns/')) {
          // A `final` then the connection HOLDS OPEN (no terminal) — the reply is rendered while
          // the terminal frame still lags, exactly the window the poll backstop can win.
          const frame = `id: 1\ndata: ${JSON.stringify({ id: 1, type: 'final', payload: { type: 'final', text: 'Gotowy plan na dziś.' } })}\n\n`;
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(enc.encode(frame));
              /* deliberately never close: no terminal frame */
            },
          });
          return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );

    const { result } = renderHook(() => useChatStream([] as ChatItem[]));
    await act(async () => {
      await result.current.send('jaki mam plan');
    });
    // The final rendered → composer unlocked, but the turn is still "active" (no terminal yet).
    await waitFor(() =>
      expect((result.current.items[1] as Extract<ChatItem, { kind: 'assistant' }>).text).toBe(
        'Gotowy plan na dziś.',
      ),
    );
    expect(result.current.durableTurnActive).toBe(true);

    // Poll backstop fires before the terminal frame: it must NOT blank the rendered reply.
    act(() => {
      result.current.forceSettleTurn();
    });

    const assistant = result.current.items[1] as Extract<ChatItem, { kind: 'assistant' }>;
    expect(assistant.text).toBe('Gotowy plan na dziś.');
    expect(assistant.failed).toBeUndefined();
    expect(result.current.durableTurnActive).toBe(false);
  });

  it('a done terminal is unchanged: the reply renders, no failed flag', async () => {
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 'turn-1' });
    stubTurnFetch(
      [{ id: 1, type: 'final', payload: { type: 'final', text: 'Twój plan na dziś.' } }],
      'done',
    );

    const { result } = renderHook(() => useChatStream([] as ChatItem[]));
    await act(async () => {
      await result.current.send('jaki mam plan');
    });
    await waitFor(() => expect(result.current.busy).toBe(false));

    const assistant = result.current.items[1] as Extract<ChatItem, { kind: 'assistant' }>;
    expect(assistant.text).toBe('Twój plan na dziś.');
    expect(assistant.failed).toBeUndefined();
    expect(assistant.failedMessage).toBeUndefined();
  });

  // #3 reopen rehydration: a turn rehydrated on reopen (seeded via initialActiveTurnId, NOT
  // send()) that then fails must still restore the user's original message on retry — the seed
  // stashes it from the loaded history, mirroring the ack path. Regression guard: the seed effect
  // originally never set activeTurnMessage, so the retry restored an empty draft.
  it('a rehydrated turn that fails restores the user message (from history) on retry', async () => {
    // No send() — the loader seeds the in-flight turn; the stubbed stream then fails.
    stubTurnFetch([], 'failed');
    const initial: ChatItem[] = [{ kind: 'user', text: 'wiadomość z reopen' }];

    const { result } = renderHook(() =>
      useChatStream(initial, undefined, { initialActiveTurnId: 'turn-1' }),
    );
    await waitFor(() => expect(result.current.busy).toBe(false));

    // The seeded live bubble was marked failed and carries the user message from `initial`.
    const failed = result.current.items[result.current.items.length - 1] as Extract<
      ChatItem,
      { kind: 'assistant' }
    >;
    expect(failed.failed).toBe(true);
    expect(failed.failedMessage).toBe('wiadomość z reopen');

    let restored: string | null = null;
    act(() => {
      restored = result.current.retryFailedTurn();
    });
    expect(restored).toBe('wiadomość z reopen');
  });

  // #3 reopen rehydration happy path: a turn rehydrated on reopen whose stream replays a `final`
  // paints the reply onto the seeded live bubble (the apply target), exactly once.
  it('a rehydrated turn that completes paints the replayed final onto the seeded bubble', async () => {
    stubTurnFetch([{ id: 1, type: 'final', payload: { type: 'final', text: 'Dokończona odpowiedź.' } }], 'done');
    const initial: ChatItem[] = [{ kind: 'user', text: 'wiadomość z reopen' }];

    const { result } = renderHook(() =>
      useChatStream(initial, undefined, { initialActiveTurnId: 'turn-1' }),
    );
    await waitFor(() => expect(result.current.busy).toBe(false));

    // [0] user, [1] the live bubble — the replayed final landed on it, once.
    expect(result.current.items).toHaveLength(2);
    const assistant = result.current.items[1] as Extract<ChatItem, { kind: 'assistant' }>;
    expect(assistant.text).toBe('Dokończona odpowiedź.');
    expect(assistant.turnId).toBe('turn-1');
    expect(assistant.failed).toBeUndefined();
  });
});
