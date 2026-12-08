import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';

// Real applyEvent, controllable sendChat + a stubbed turn stream: the race under test is
// "proactive message lands while a chat turn is streaming" — applyEvent targets the LAST assistant
// item, so an unbuffered append would hijack the `final`. The reply lands only on `final` (no
// deltas). sendChat returns a turn ack; the turn stream (/api/turns/...) replays the events.
const { sendChatMock } = vi.hoisted(() => ({ sendChatMock: vi.fn() }));
vi.mock('@/ui/chat/chatClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/ui/chat/chatClient')>()),
  sendChat: (...a: unknown[]) => sendChatMock(...a),
}));

import { useChatStream } from '@/ui/chat/useChatStream';
import type { ChatItem } from '@/ui/chat/chatClient';

const evFrame = (id: number, payload: Record<string, unknown>) =>
  `id: ${id}\ndata: ${JSON.stringify({ id, type: payload.type, payload })}\n\n`;
const ctlFrame = (type: string, payload: Record<string, unknown>) =>
  `data: ${JSON.stringify({ type, payload })}\n\n`;

// A turn-stream body: the given frames, then a terminal `end` so the resumable reader settles.
function stubTurnFetch(frames: string[]) {
  const enc = new TextEncoder();
  const body = frames.join('') + ctlFrame('end', { status: 'done' });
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

// Enqueue `firstFrames` immediately, then (after `release` resolves) the trailing frames + the
// terminal `end`. Models the server's final→terminal poll gap and lets a test append a proactive
// message while the turn is still streaming.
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
          c.enqueue(enc.encode(restFrames.join('') + ctlFrame('end', { status: 'done' })));
          c.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }),
  );
}

describe('useChatStream proactive buffering', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    sendChatMock.mockReset();
  });

  it('buffers proactive messages during a stream and flushes them after the final event', async () => {
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 'turn-1' });
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    // A tool runs mid-stream (working card), then the `final` is gated so a proactive message can
    // arrive while the turn is still streaming.
    stubTurnFetchGapped(
      [
        ctlFrame('hello', { jobId: 'turn-1', status: 'running', attempt: 1 }),
        evFrame(1, { type: 'tool_use', toolUseId: 't1', name: 'get_plan_item', input: {} }),
      ],
      gate,
      [evFrame(2, { type: 'final', text: 'Cześć!' })],
    );

    const { result } = renderHook(() => useChatStream([] as ChatItem[]));

    await act(async () => {
      await result.current.send('hej');
    });
    // The tool chip landed on the streaming bubble; the turn is still busy (final gated).
    await waitFor(() => expect(result.current.busy).toBe(true));
    await waitFor(() =>
      expect(
        (result.current.items[1] as Extract<ChatItem, { kind: 'assistant' }>).toolChips,
      ).toHaveLength(1),
    );

    // A proactive message arrives mid-stream — it must NOT become the last item yet, or it would
    // hijack the streaming bubble's `final`.
    act(() => {
      result.current.appendProactive([
        { content: '[trener] Dzień zamknięty.', createdAt: '2026-06-12T10:00:00.000Z' },
      ]);
    });
    // Still buffered: only the user + streaming assistant bubble are present.
    expect(result.current.items).toHaveLength(2);

    // Release the `final`: the reply lands, the turn settles, and the buffered proactive flushes.
    await act(async () => {
      release();
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.busy).toBe(false));

    const items = result.current.items;
    expect(items).toHaveLength(3);
    // The streaming bubble received its `final` untouched by the proactive append.
    expect(items[1]).toMatchObject({ kind: 'assistant', text: 'Cześć!' });
    // The proactive message flushed to the end after the stream settled.
    expect(items[2]).toMatchObject({
      kind: 'assistant',
      source: 'proactive',
      text: '[trener] Dzień zamknięty.',
    });
  });

  const openerForm = {
    questions: [
      {
        type: 'single_select' as const,
        key: 'co_sie_dzialo',
        question: 'Co się działo w te dni?',
        options: [
          { value: 'nie', label: 'Nie trenowałem' },
          { value: 'opowiem', label: 'Opowiem' },
        ],
      },
    ],
  };

  it('appends immediately when no stream is in flight', () => {
    const { result } = renderHook(() => useChatStream([]));
    act(() => {
      result.current.appendProactive([
        { content: 'Hej!', createdAt: '2026-06-12T10:00:00.000Z' },
      ]);
    });
    expect(result.current.items).toHaveLength(1);
    expect(result.current.items[0]).toMatchObject({ source: 'proactive', text: 'Hej!' });
  });

  it('carries a CTA from a proactive message onto the rendered item (live path)', () => {
    // The poller delivers the first close-day message with metadata.cta='install_pwa';
    // the live path must put it on the ChatItem so CtaCard can render it without a reload.
    const { result } = renderHook(() => useChatStream([]));
    act(() => {
      result.current.appendProactive([
        { content: 'Pierwszy dzień zamknięty!', createdAt: '2026-06-12T10:00:00.000Z', cta: 'install_pwa' },
      ]);
    });
    expect(result.current.items[0]).toMatchObject({ source: 'proactive', cta: 'install_pwa' });
  });

  it('omits cta on the item when the proactive message has none', () => {
    const { result } = renderHook(() => useChatStream([]));
    act(() => {
      result.current.appendProactive([
        { content: 'Bez CTA.', createdAt: '2026-06-12T10:00:00.000Z' },
      ]);
    });
    const item = result.current.items[0] as { cta?: unknown };
    expect(item.cta).toBeUndefined();
  });

  it('carries a form from a proactive message onto the rendered item (background opener)', () => {
    // The background comeback opener (#5) is delivered by the proactive poller and (often)
    // carries metadata.form. The live path must land it on the ChatItem so the thread renders
    // a StructuredForm without a reload — otherwise the opener's quick-answer form vanishes.
    const { result } = renderHook(() => useChatStream([]));
    act(() => {
      result.current.appendProactive([
        { content: 'Witaj z powrotem! Co się działo?', createdAt: '2026-06-12T10:00:00.000Z', form: openerForm },
      ]);
    });
    expect(result.current.items[0]).toMatchObject({
      kind: 'assistant',
      source: 'proactive',
      text: 'Witaj z powrotem! Co się działo?',
      form: openerForm,
    });
  });

  it('omits the form on the item when the proactive message has none', () => {
    const { result } = renderHook(() => useChatStream([]));
    act(() => {
      result.current.appendProactive([
        { content: 'Bez formularza.', createdAt: '2026-06-12T10:00:00.000Z' },
      ]);
    });
    const item = result.current.items[0] as { form?: unknown };
    expect(item.form).toBeUndefined();
  });

  it('carries citations and videos from a proactive message onto the rendered item', () => {
    const citations = [{ uri: 'https://example.test', title: 'Źródło' }];
    const videos = [
      { slug: 's', namePl: 'Nazwa', videoId: 'abcdefghijk', startSec: 0, title: 't', author: 'a' },
    ];
    const { result } = renderHook(() => useChatStream([]));
    act(() => {
      result.current.appendProactive([
        { content: 'Z mediami.', createdAt: '2026-06-12T10:00:00.000Z', citations, videos },
      ]);
    });
    expect(result.current.items[0]).toMatchObject({ source: 'proactive', citations, videos });
  });
});

describe('useChatStream — CTA on the streamed reply (C3c live delivery)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    sendChatMock.mockReset();
  });

  it('attaches a cta carried on the terminal `final` to the assistant bubble', async () => {
    // The chat route computes the comeback-reconcile CTA AFTER the agent run and re-emits
    // it on the terminal `final`. applyEvent must land it on the streaming bubble so CtaCard
    // renders without a reload.
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 'turn-1' });
    stubTurnFetch([
      evFrame(1, { type: 'final', text: 'Świetnie, nadrobiliśmy.', cta: 'enable_notifications' }),
    ]);
    const { result } = renderHook(() => useChatStream([]));
    await act(async () => {
      await result.current.send('wczoraj chorowałem');
    });
    await waitFor(() => expect(result.current.busy).toBe(false));
    // [0] = optimistic user message, [1] = the streamed assistant reply.
    expect(result.current.items[1]).toMatchObject({
      kind: 'assistant',
      text: 'Świetnie, nadrobiliśmy.',
      cta: 'enable_notifications',
    });
  });

  it('leaves the assistant bubble without a cta when `final` carries none', async () => {
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 'turn-1' });
    stubTurnFetch([evFrame(1, { type: 'final', text: 'Spoko.' })]);
    const { result } = renderHook(() => useChatStream([]));
    await act(async () => {
      await result.current.send('cześć');
    });
    await waitFor(() => expect(result.current.busy).toBe(false));
    const item = result.current.items[1] as { cta?: unknown };
    expect(item.cta).toBeUndefined();
  });
});
