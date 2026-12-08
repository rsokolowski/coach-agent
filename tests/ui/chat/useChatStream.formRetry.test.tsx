import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

// Bug: when a durable FORM-answer turn fails, retrying it dumped the serialized "Form answers:\n-
// key: <json>" machine text into the composer (the user then resent raw JSON gibberish). On retry
// a failed form turn must re-PRESENT the form (a fresh pending form to re-answer), not the text.
const { sendChatMock } = vi.hoisted(() => ({ sendChatMock: vi.fn() }));
vi.mock('@/ui/chat/chatClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/ui/chat/chatClient')>()),
  sendChat: (...a: unknown[]) => sendChatMock(...a),
}));

import { useChatStream } from '@/ui/chat/useChatStream';
import type { ChatItem } from '@/ui/chat/chatClient';
import type { StructuredForm } from '@/server/agent/types';

// A turn stream that fails (an `end{status:failed}` terminal) with no prior events.
function stubFailedTurn() {
  const enc = new TextEncoder();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (typeof url === 'string' && url.includes('/api/turns/')) {
        const frame = `data: ${JSON.stringify({ type: 'end', payload: { status: 'failed' } })}\n\n`;
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode(frame));
            c.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
}

const form: StructuredForm = {
  questions: [
    {
      type: 'single_select',
      key: 'equipment',
      question: 'Jaki masz sprzęt?',
      options: [{ value: 'pullup_bar', label: 'Drążek' }],
    },
  ],
};

describe('useChatStream — failed FORM-answer turn retry', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    sendChatMock.mockReset();
  });

  it('re-presents the form on retry instead of restoring serialized "Form answers:" text', async () => {
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 'turn-form' });
    stubFailedTurn();

    const initial: ChatItem[] = [{ kind: 'assistant', text: 'Pytanie', toolChips: [], form }];
    const { result } = renderHook(() =>
      useChatStream(initial),
    );

    // Submit the form, then the durable turn fails.
    act(() => {
      result.current.submitForm({ equipment: { value: 'pullup_bar' } }, form);
    });
    await waitFor(() => expect(result.current.busy).toBe(false));

    // The failed bubble carries the form it was answering (so retry can re-present it).
    const failed = result.current.items.find(
      (it) => it.kind === 'assistant' && it.failed,
    ) as Extract<ChatItem, { kind: 'assistant' }>;
    expect(failed.failed).toBe(true);
    expect(failed.failedForm).toBe(form);

    // Retry: returns null (composer NOT populated with gibberish) and the form is re-presented.
    let restored: string | null = 'unset';
    act(() => {
      restored = result.current.retryFailedTurn();
    });
    expect(restored).toBeNull();

    // The form is pending again (a non-failed assistant item carrying the form, last in the thread).
    const last = result.current.items[result.current.items.length - 1] as Extract<
      ChatItem,
      { kind: 'assistant' }
    >;
    expect(last.form).toBe(form);
    expect(last.failed).toBeUndefined();
    // No failed bubble lingers, and nothing carries the serialized "Form answers:" text.
    expect(result.current.items.some((it) => it.kind === 'assistant' && it.failed)).toBe(false);
  });

  it('a rehydrated failed form turn does NOT restore serialized "Form answers:" gibberish on retry', async () => {
    stubFailedTurn();
    // Reopen mid-turn: the in-flight turn's user row carries the serialized form-answer text.
    // historyItems strips the asking form from an answered message, so it is NOT in `initial` and
    // the form structure can't be recovered — but retry must still never dump the machine text.
    const initial: ChatItem[] = [
      {
        kind: 'user',
        text: 'Form answers:\n- equipment: "pullup_bar"',
        formAnswers: [{ key: 'equipment', label: 'Jaki masz sprzęt?', value: 'Drążek' }],
      },
    ];
    const { result } = renderHook(() =>
      useChatStream(initial, undefined, {
        initialActiveTurnId: 'turn-reopen-form',
      }),
    );
    await waitFor(() => expect(result.current.busy).toBe(false));

    const failed = result.current.items.find(
      (it) => it.kind === 'assistant' && it.failed,
    ) as Extract<ChatItem, { kind: 'assistant' }>;
    expect(failed.failed).toBe(true);
    expect(failed.failedForm).toBeUndefined(); // form stripped on reload, not recoverable

    let restored: string | null = 'unset';
    act(() => {
      restored = result.current.retryFailedTurn();
    });
    // No gibberish restored, and the failed bubble is dropped.
    expect(restored).toBeNull();
    expect(result.current.items.some((it) => it.kind === 'assistant' && it.failed)).toBe(false);
  });

  it('a plain-text turn still restores its text on retry (no form regression)', async () => {
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 'turn-text' });
    stubFailedTurn();

    const { result } = renderHook(() =>
      useChatStream([] as ChatItem[]),
    );
    await act(async () => {
      await result.current.send('zwykła wiadomość');
    });
    await waitFor(() => expect(result.current.busy).toBe(false));

    let restored: string | null = null;
    act(() => {
      restored = result.current.retryFailedTurn();
    });
    expect(restored).toBe('zwykła wiadomość');
  });
});
