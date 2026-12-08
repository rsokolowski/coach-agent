import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { ChatPanel } from '@/ui/chat/ChatPanel';

// next/navigation throws outside an app-router context.
const { refreshMock } = vi.hoisted(() => ({ refreshMock: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: refreshMock, push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/chat',
  useSearchParams: () => new URLSearchParams(),
}));

const { sendChatMock } = vi.hoisted(() => ({ sendChatMock: vi.fn() }));
vi.mock('@/ui/chat/chatClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/ui/chat/chatClient')>()),
  sendChat: (...a: unknown[]) => sendChatMock(...a),
}));

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

const input = () => screen.getByPlaceholderText(messages.Chat.placeholder) as HTMLInputElement;
const sendBtn = () => screen.getByRole('button', { name: messages.Chat.send });

// A turn stream that ends with a `failed` terminal control frame (no coach reply persisted).
function failedTurnStream(): Promise<Response> {
  const enc = new TextEncoder();
  const body = `data: ${JSON.stringify({ type: 'end', payload: { status: 'failed' } })}\n\n`;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode(body));
      c.close();
    },
  });
  return Promise.resolve(
    new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
  );
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (typeof url === 'string' && url.includes('/api/jobs/running')) {
        // The poll never reports a chat_turn → the ONLY way the composer unlocks is the fast
        // failed-terminal path (not the poll backstop).
        return new Response(JSON.stringify({ jobs: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (typeof url === 'string' && url.includes('/api/turns/')) return failedTurnStream();
      if (typeof url === 'string' && url.includes('/api/chat/proactive')) {
        return new Response(JSON.stringify({ messages: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  sendChatMock.mockReset();
  refreshMock.mockClear();
});

describe('ChatPanel — error-terminal UX (F1)', () => {
  it('a failed turn → error notice + retry affordance, composer unlocked, no reply bubble', async () => {
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 'turn-1' });
    render(wrap(<ChatPanel initial={[]} hasActiveGoal pollMs={20} idlePollMs={20} />));

    fireEvent.change(input(), { target: { value: 'jaki mam plan' } });
    fireEvent.submit(sendBtn().closest('form')!);

    // The failed terminal arrives: the error notice + retry affordance render.
    await waitFor(() =>
      expect(screen.getByText(messages.Chat.turnFailed)).toBeInTheDocument(),
    );
    const retry = screen.getByRole('button', { name: messages.Chat.turnRetry });
    expect(retry).toBeInTheDocument();

    // The composer is unlocked immediately on the failed terminal (poll never reported a turn).
    await waitFor(() => expect(input()).not.toBeDisabled());
  });

  it('clicking retry restores the exact original message to the composer', async () => {
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 'turn-1' });
    render(wrap(<ChatPanel initial={[]} hasActiveGoal pollMs={20} idlePollMs={20} />));

    fireEvent.change(input(), { target: { value: 'nie gub tego tekstu' } });
    fireEvent.submit(sendBtn().closest('form')!);

    const retry = await screen.findByRole('button', { name: messages.Chat.turnRetry });
    // After send the composer optimistically cleared.
    expect(input()).toHaveValue('');
    fireEvent.click(retry);
    // The exact original text is restored so the user can resend.
    expect(input()).toHaveValue('nie gub tego tekstu');
    // The failed turn notice is gone (the bubble was dropped).
    expect(screen.queryByText(messages.Chat.turnFailed)).not.toBeInTheDocument();
  });
});
