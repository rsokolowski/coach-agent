import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { ExerciseChatSheet } from '@/ui/today/ExerciseChatSheet';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

function jsonAck(turnId: string): Response {
  return new Response(JSON.stringify({ turnId }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

// A turn-stream body carrying the given `final` text, terminated by an `end` so the resumable
// reader settles onTerminal.
function turnStreamResponse(finalText: string): Response {
  const enc = new TextEncoder();
  const body =
    `id: 1\ndata: ${JSON.stringify({ id: 1, type: 'final', payload: { type: 'final', text: finalText } })}\n\n` +
    `data: ${JSON.stringify({ type: 'end', payload: { status: 'done' } })}\n\n`;
  return new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(body));
        c.close();
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('ExerciseChatSheet', () => {
  const props = { planItemId: 'pi-1', exerciseName: 'podciąganie', onClose: vi.fn() };

  it('renders a dialog with the exercise name in the header', () => {
    render(wrap(<ExerciseChatSheet {...props} />));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toBeInTheDocument();
    expect(screen.getByText(messages.Today.exerciseChatTitle)).toBeInTheDocument();
    expect(screen.getByText('podciąganie')).toBeInTheDocument();
  });

  it('sends the message with exerciseContext and renders the reply', async () => {
    const fetchMock = vi.fn(async (url: unknown) => {
      if (url === '/api/chat') return jsonAck('turn-1');
      if (typeof url === 'string' && url.includes('/api/turns/')) {
        return turnStreamResponse('Spróbuj wariantu na drążku.');
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(wrap(<ExerciseChatSheet {...props} />));
    fireEvent.change(screen.getByPlaceholderText(messages.Chat.placeholder), {
      target: { value: 'jak to zrobić?' },
    });
    fireEvent.submit(screen.getByRole('button', { name: messages.Chat.send }).closest('form')!);

    await waitFor(() =>
      expect(screen.getByText('Spróbuj wariantu na drążku.')).toBeInTheDocument(),
    );
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({
      message: 'jak to zrobić?',
      exerciseContext: { planItemId: 'pi-1', exerciseName: 'podciąganie' },
    });
  });

  it('retries a network-dropped send once with the same requestId (safe re-attach)', async () => {
    // The ack route dedups by requestId, so a lost-ack retry re-attaches to the user's own
    // in-flight turn instead of 409ing. Two POSTs, identical requestId.
    const bodies: string[] = [];
    let chatPosts = 0;
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      if (url === '/api/chat') {
        chatPosts += 1;
        bodies.push(init?.body as string);
        if (chatPosts === 1) throw new TypeError('Failed to fetch'); // lost ack
        return jsonAck('turn-9');
      }
      if (typeof url === 'string' && url.includes('/api/turns/')) {
        const enc = new TextEncoder();
        const body = `data: ${JSON.stringify({ type: 'end', payload: { status: 'done' } })}\n\n`;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(enc.encode(body));
              c.close();
            },
          }),
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(wrap(<ExerciseChatSheet {...props} />));
    fireEvent.change(screen.getByPlaceholderText(messages.Chat.placeholder), {
      target: { value: 'jak to zrobić?' },
    });
    fireEvent.submit(screen.getByRole('button', { name: messages.Chat.send }).closest('form')!);

    await waitFor(() => expect(chatPosts).toBe(2));
    const first = JSON.parse(bodies[0]!) as { requestId?: string };
    const second = JSON.parse(bodies[1]!) as { requestId?: string };
    expect(first.requestId).toBeTruthy();
    expect(second.requestId).toBe(first.requestId);
  });

  it('focuses the message input on open', () => {
    render(wrap(<ExerciseChatSheet {...props} />));
    expect(screen.getByPlaceholderText(messages.Chat.placeholder)).toHaveFocus();
  });

  it('calls onClose from the close button', () => {
    const onClose = vi.fn();
    render(wrap(<ExerciseChatSheet {...props} onClose={onClose} />));
    fireEvent.click(screen.getByRole('button', { name: messages.Today.closeChat }));
    expect(onClose).toHaveBeenCalled();
  });
});
