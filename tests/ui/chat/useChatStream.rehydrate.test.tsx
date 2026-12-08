import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';

// Reopen-rehydration (#3): the chat page loader resolves the user's in-flight chat_turn and
// passes its id as `initialActiveTurnId`. On mount the hook must seed the live state — busy
// on, a trailing placeholder assistant bubble tagged with the turn id, and `useTurnStream`
// attached to that turn — so the reopened page shows the in-bubble working card instead of a
// bare, lost-looking user message. We stub useTurnStream to a no-op that records the turnId it
// was attached to (we only assert the seed; the tail itself is covered elsewhere).
const { turnStreamCalls } = vi.hoisted(() => ({ turnStreamCalls: [] as (string | null)[] }));
vi.mock('@/ui/turns/useTurnStream', () => ({
  useTurnStream: (turnId: string | null) => {
    turnStreamCalls.push(turnId);
  },
}));

import { useChatStream } from '@/ui/chat/useChatStream';
import type { ChatItem } from '@/ui/chat/chatClient';

afterEach(() => {
  turnStreamCalls.length = 0;
});

describe('useChatStream — reopen rehydration (#3)', () => {
  it('seeds busy + a placeholder + attaches the turn stream when initial ends on a user item', () => {
    const initial: ChatItem[] = [{ kind: 'user', text: 'jaki mam plan' }];
    const { result } = renderHook(() =>
      useChatStream(initial, undefined, { initialActiveTurnId: 'turn-1' }),
    );

    // The composer is locked — the in-flight turn is being tailed.
    expect(result.current.busy).toBe(true);
    expect(result.current.durableTurnActive).toBe(true);

    // A trailing empty assistant bubble tagged with the turn id was appended (the working card).
    expect(result.current.items).toHaveLength(2);
    const last = result.current.items[1] as Extract<ChatItem, { kind: 'assistant' }>;
    expect(last.kind).toBe('assistant');
    expect(last.text).toBe('');
    expect(last.turnId).toBe('turn-1');

    // useTurnStream was attached to the seeded turn (initialized from initialActiveTurnId).
    expect(turnStreamCalls).toContain('turn-1');
  });

  it('does NOT append a duplicate placeholder when initial already ends on the turn assistant', () => {
    const initial: ChatItem[] = [
      { kind: 'user', text: 'jaki mam plan' },
      { kind: 'assistant', text: '', toolChips: [], turnId: 'turn-1' },
    ];
    const { result } = renderHook(() =>
      useChatStream(initial, undefined, { initialActiveTurnId: 'turn-1' }),
    );

    // No second placeholder — the existing assistant bubble for this turn is reused.
    expect(result.current.items).toHaveLength(2);
    expect(result.current.busy).toBe(true);
    expect(turnStreamCalls).toContain('turn-1');
  });

  it('reuses (and moves to the end) a mid-list persisted turn row instead of duplicating it', () => {
    // The reopen-window race: the runner persisted the turn's assistant row, then a proactive
    // (close_day) row sorted AFTER it before the job flipped done. The turn row is NOT last. A
    // last-item-only guard would append a 2nd placeholder for the same turn → the replayed `final`
    // would render the reply twice. Instead the existing turn row is moved to the end as the live
    // bubble (no duplicate), and the trailing proactive row is preserved.
    const initial: ChatItem[] = [
      { kind: 'user', text: 'jaki mam plan' },
      { kind: 'assistant', text: 'Odpowiedź tury.', toolChips: [], turnId: 'turn-1' },
      { kind: 'assistant', text: 'Proaktywna notka.', toolChips: [], source: 'proactive' },
    ];
    const { result } = renderHook(() =>
      useChatStream(initial, undefined, { initialActiveTurnId: 'turn-1' }),
    );

    // Still 3 items — no duplicate placeholder was appended.
    expect(result.current.items).toHaveLength(3);
    // Exactly ONE item carries turn-1.
    const turnItems = result.current.items.filter(
      (it) => it.kind === 'assistant' && it.turnId === 'turn-1',
    );
    expect(turnItems).toHaveLength(1);
    // The turn bubble is now LAST (the apply target for the replayed final), reset to empty.
    const last = result.current.items[2] as Extract<ChatItem, { kind: 'assistant' }>;
    expect(last.turnId).toBe('turn-1');
    expect(last.text).toBe('');
    // The proactive row survived (moved up one slot), not dropped.
    const proactive = result.current.items[1] as Extract<ChatItem, { kind: 'assistant' }>;
    expect(proactive.text).toBe('Proaktywna notka.');
  });

  it('no seed when initialActiveTurnId is absent (normal load)', () => {
    const initial: ChatItem[] = [
      { kind: 'user', text: 'cześć' },
      { kind: 'assistant', text: 'Hej!', toolChips: [] },
    ];
    const { result } = renderHook(() => useChatStream(initial));

    expect(result.current.busy).toBe(false);
    expect(result.current.durableTurnActive).toBe(false);
    expect(result.current.items).toHaveLength(2);
    expect(turnStreamCalls).toContain(null);
  });
});
