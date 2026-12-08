import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

// syncThread replaces the thread from a freshly-fetched server history when this window is idle.
// We stub useTurnStream to record which turnId it was attached to (and capture its callbacks so a
// test can drive a `final`+terminal onto a re-attached turn), mirroring the rehydrate test.
const { turnStreamCalls, lastHandlers } = vi.hoisted(() => ({
  turnStreamCalls: [] as (string | null)[],
  lastHandlers: { current: null as null | { onEvent: (ev: unknown) => void; onTerminal: (s: string) => void } },
}));
vi.mock('@/ui/turns/useTurnStream', () => ({
  useTurnStream: (turnId: string | null, handlers: { onEvent: (ev: unknown) => void; onTerminal: (s: string) => void }) => {
    turnStreamCalls.push(turnId);
    lastHandlers.current = handlers;
  },
}));

// A hanging sendChat so the busy-mid-send test can hold busyRef true without a real network call.
const { sendChatMock } = vi.hoisted(() => ({ sendChatMock: vi.fn() }));
vi.mock('@/ui/chat/chatClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/ui/chat/chatClient')>()),
  sendChat: (...a: unknown[]) => sendChatMock(...a),
}));

import { useChatStream } from '@/ui/chat/useChatStream';
import type { ChatItem } from '@/ui/chat/chatClient';

afterEach(() => {
  turnStreamCalls.length = 0;
  lastHandlers.current = null;
});

function assistant(text: string, createdAt: string, extra: Partial<Extract<ChatItem, { kind: 'assistant' }>> = {}): ChatItem {
  return { kind: 'assistant', text, toolChips: [], createdAt, ...extra };
}
function user(text: string, createdAt: string): ChatItem {
  return { kind: 'user', text, createdAt };
}

describe('useChatStream — syncThread (visibility re-sync)', () => {
  it('replaces an idle stale thread with newer fresh rows and returns true', () => {
    const initial: ChatItem[] = [user('cześć', '2026-06-12T08:00:00.000Z')];
    const { result } = renderHook(() => useChatStream(initial));

    const fresh: ChatItem[] = [
      user('cześć', '2026-06-12T08:00:00.000Z'),
      assistant('Hej!', '2026-06-12T08:00:05.000Z'),
    ];
    let ret: boolean | undefined;
    act(() => {
      ret = result.current.syncThread(fresh, null);
    });
    expect(ret).toBe(true);
    expect(result.current.items).toHaveLength(2);
    expect(result.current.items[1]).toMatchObject({ kind: 'assistant', text: 'Hej!' });
  });

  it('skips (returns false) when the window is busy mid-send — items untouched', async () => {
    // sendChat never resolves → busy stays true for the whole test.
    sendChatMock.mockReturnValue(new Promise(() => {}));
    const { result } = renderHook(() => useChatStream([]));
    let ret: boolean | undefined;
    await act(async () => {
      void result.current.send('robie cos');
    });
    expect(result.current.busy).toBe(true);
    const before = result.current.items;
    act(() => {
      ret = result.current.syncThread([assistant('nowe', '2030-01-01T00:00:00.000Z')], null);
    });
    expect(ret).toBe(false);
    expect(result.current.items).toBe(before);
  });

  it('skips when this window is already tailing a turn (activeTurnId set)', () => {
    const initial: ChatItem[] = [user('jaki mam plan', '2026-06-12T08:00:00.000Z')];
    const { result } = renderHook(() =>
      useChatStream(initial, undefined, { initialActiveTurnId: 'turn-1' }),
    );
    expect(result.current.activeTurnId).toBe('turn-1');
    let ret: boolean | undefined;
    act(() => {
      ret = result.current.syncThread([assistant('nowe', '2030-01-01T00:00:00.000Z')], null);
    });
    expect(ret).toBe(false);
  });

  it('skips on no news (fresh <= current) and no active turn — a trailing failed bubble survives', () => {
    const failed: ChatItem[] = [
      user('cześć', '2026-06-12T08:00:00.000Z'),
      assistant('', '2026-06-12T08:00:01.000Z', { failed: true, failedMessage: 'cześć' }),
    ];
    const { result } = renderHook(() => useChatStream(failed));
    // Fresh history has ONLY the persisted user row (the hard failure persisted no reply), older
    // than the local failed bubble → no news.
    let ret: boolean | undefined;
    act(() => {
      ret = result.current.syncThread([user('cześć', '2026-06-12T08:00:00.000Z')], null);
    });
    expect(ret).toBe(false);
    // The client-only failed bubble is preserved.
    const last = result.current.items[1] as Extract<ChatItem, { kind: 'assistant' }>;
    expect(last.failed).toBe(true);
  });

  it('is not masked by a live-delivered proactive row: newer chat rows still replace the thread', () => {
    // The poller (which runs first on the same visibility edge) appended a proactive row that is
    // the NEWEST item in both lists. The guard must ignore proactive rows on both sides —
    // comparing full lists would read this as "no news" and permanently mask the missed chat rows.
    const initial: ChatItem[] = [
      user('stara wiadomość', '2026-06-12T08:00:00.000Z'),
      assistant('Dzień zamknięty.', '2026-06-12T10:05:00.000Z', { source: 'proactive' }),
    ];
    const { result } = renderHook(() => useChatStream(initial));

    const fresh: ChatItem[] = [
      user('stara wiadomość', '2026-06-12T08:00:00.000Z'),
      user('przegapiona wiadomość', '2026-06-12T10:00:00.000Z'),
      assistant('Przegapiona odpowiedź.', '2026-06-12T10:01:00.000Z'),
      assistant('Dzień zamknięty.', '2026-06-12T10:05:00.000Z', { source: 'proactive' }),
    ];
    let ret: boolean | undefined;
    act(() => {
      ret = result.current.syncThread(fresh, null);
    });
    expect(ret).toBe(true);
    expect(result.current.items).toHaveLength(4);
    expect(result.current.items[2]).toMatchObject({ kind: 'assistant', text: 'Przegapiona odpowiedź.' });
  });

  it('still skips when the only news is a proactive row (the poller owns proactive delivery)', () => {
    const initial: ChatItem[] = [
      user('stara wiadomość', '2026-06-12T08:00:00.000Z'),
      assistant('Odp.', '2026-06-12T08:00:05.000Z'),
      assistant('Dzień zamknięty.', '2026-06-12T10:05:00.000Z', { source: 'proactive' }),
    ];
    const { result } = renderHook(() => useChatStream(initial));
    // Fresh contains the same chat rows + the proactive row — no new CHAT news, no replace.
    let ret: boolean | undefined;
    act(() => {
      ret = result.current.syncThread([...initial], null);
    });
    expect(ret).toBe(false);
  });

  it('attaches a server active turn while idle: replaces, appends the live bubble last + busy, and a final settles it', () => {
    const initial: ChatItem[] = [user('jaki mam plan', '2026-06-12T08:00:00.000Z')];
    const { result } = renderHook(() => useChatStream(initial));
    expect(result.current.activeTurnId).toBeNull();

    const fresh: ChatItem[] = [
      user('jaki mam plan', '2026-06-12T08:00:00.000Z'),
      // The persisted (still-empty) turn row already tagged with the turn id.
      assistant('', '2026-06-12T08:00:02.000Z', { turnId: 'turn-live' }),
    ];
    let ret: boolean | undefined;
    act(() => {
      ret = result.current.syncThread(fresh, 'turn-live');
    });
    expect(ret).toBe(true);
    expect(result.current.busy).toBe(true);
    expect(result.current.activeTurnId).toBe('turn-live');
    // The live bubble is LAST and tagged with the turn id.
    const last = result.current.items[result.current.items.length - 1] as Extract<ChatItem, { kind: 'assistant' }>;
    expect(last.turnId).toBe('turn-live');
    expect(last.text).toBe('');
    // useTurnStream is now attached to the new turn id.
    expect(turnStreamCalls).toContain('turn-live');

    // A final lands the reply on the bubble; the terminal settles the turn (composer unlocks).
    // useTurnStream feeds TurnEvents ({ type, payload }); the hook maps them via turnEventToServerEvent.
    act(() => lastHandlers.current!.onEvent({ type: 'final', payload: { type: 'final', text: 'Twój plan…' } }));
    const settled = result.current.items[result.current.items.length - 1] as Extract<ChatItem, { kind: 'assistant' }>;
    expect(settled.text).toBe('Twój plan…');
    act(() => lastHandlers.current!.onTerminal('done'));
    expect(result.current.busy).toBe(false);
    expect(result.current.activeTurnId).toBeNull();
  });
});
