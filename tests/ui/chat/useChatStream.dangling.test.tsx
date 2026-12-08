import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

// A sendChat that REJECTS (a network drop that survived the single retry, or a thrown HTTP error):
// send()'s catch must surface the friendly error note on the placeholder bubble and settle busy,
// never leaking the raw technical error. (A turn that acks but then produces no reply is the turn
// stream's concern — covered by useChatStream.sync/errorTerminal.)
const { sendChatMock } = vi.hoisted(() => ({ sendChatMock: vi.fn() }));
vi.mock('@/ui/chat/chatClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/ui/chat/chatClient')>()),
  sendChat: (...a: unknown[]) => sendChatMock(...a),
}));

import { useChatStream } from '@/ui/chat/useChatStream';
import { CHAT_STREAM_ERROR_TEXT } from '@/ui/chat/chatClient';
import type { ChatItem } from '@/ui/chat/chatClient';

describe('useChatStream — sendChat rejection', () => {
  afterEach(() => sendChatMock.mockReset());

  it('surfaces only the error note and settles busy when sendChat rejects', async () => {
    sendChatMock.mockRejectedValue(new Error('połączenie zerwane'));

    const { result } = renderHook(() => useChatStream([] as ChatItem[]));
    await act(async () => {
      await result.current.send('cześć');
    });

    await waitFor(() => expect(result.current.busy).toBe(false));
    const last = result.current.items[result.current.items.length - 1] as
      | Extract<ChatItem, { kind: 'assistant' }>
      | undefined;
    expect(last?.kind).toBe('assistant');
    // Nothing was painted into the bubble; only the friendly note. The raw
    // "połączenie zerwane" must NOT leak to the user.
    expect(last?.text).toBe(CHAT_STREAM_ERROR_TEXT);
    expect(last?.text).not.toContain('połączenie zerwane');
  });
});
