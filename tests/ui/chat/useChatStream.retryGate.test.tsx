import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useChatStream } from '@/ui/chat/useChatStream';
import type { ChatItem } from '@/ui/chat/chatClient';

// The lost-ack retry (§16 m7): a network-dropped send is retried once with the SAME requestId so
// the ack re-attaches to the user's own in-flight turn instead of 409ing. It is safe because the
// ack route dedups by requestId (a re-sent request the server already ran re-attaches instead of
// double-running).
//
// We drive the REAL send() and the REAL sendChat (NOT a wholesale sendChat mock) so the retry
// branch in chatClient actually executes; we stub global fetch to control the network outcome and
// count the POSTs to /api/chat. The turn-stream fetch (/api/turns/...) settles the resumable reader
// onTerminal.
describe('useChatStream — lost-ack retry (§16 m7)', () => {
  afterEach(() => vi.unstubAllGlobals());

  function isChatPost(url: unknown): boolean {
    return typeof url === 'string' && url === '/api/chat';
  }

  // A turn-stream SSE body terminated by an `end` so the resumable reader resolves onTerminal.
  function turnStreamResponse(): Response {
    const enc = new TextEncoder();
    const body =
      `id: 1\ndata: ${JSON.stringify({ id: 1, type: 'final', payload: { type: 'final', text: 'Gotowe.' } })}\n\n` +
      `data: ${JSON.stringify({ type: 'end', payload: { status: 'done' } })}\n\n`;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(body));
        c.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }

  function jsonAck(turnId: string): Response {
    return new Response(JSON.stringify({ turnId }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  it('a dropped ack IS retried once with the SAME requestId (re-attach)', async () => {
    // The first POST /api/chat rejects (lost ack); the retry re-attaches by the SAME requestId and
    // the JSON {turnId} ack lands. Two POSTs, identical requestId — the re-attach behavior.
    const chatBodies: string[] = [];
    let chatPosts = 0;
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      if (isChatPost(url)) {
        chatPosts += 1;
        chatBodies.push(init?.body as string);
        if (chatPosts === 1) throw new TypeError('Failed to fetch'); // lost ack
        return jsonAck('turn-1');
      }
      if (typeof url === 'string' && url.includes('/api/turns/')) return turnStreamResponse();
      throw new Error(`unexpected fetch ${String(url)}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useChatStream([]));
    await act(async () => {
      await result.current.send('cześć');
    });
    await waitFor(() => expect(result.current.busy).toBe(false));

    // Exactly one retry: two POSTs to /api/chat.
    expect(chatPosts).toBe(2);
    // Both carry the SAME requestId so the ack re-attaches to the user's own in-flight turn.
    const first = JSON.parse(chatBodies[0]!) as { requestId?: string };
    const second = JSON.parse(chatBodies[1]!) as { requestId?: string };
    expect(first.requestId).toBeTruthy();
    expect(second.requestId).toBe(first.requestId);
    // The re-attach tailed the turn stream and rendered the final reply.
    const assistant = result.current.items[1] as Extract<ChatItem, { kind: 'assistant' }>;
    expect(assistant.text).toBe('Gotowe.');
    expect(assistant.turnId).toBe('turn-1');
  });
});
