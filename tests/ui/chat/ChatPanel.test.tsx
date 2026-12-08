import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { ChatPanel } from '@/ui/chat/ChatPanel';

// ChatPanel uses useRouter().refresh() to re-render the server components (incl. the
// shared layout that owns the unread-chat badge). next/navigation's real useRouter
// throws outside an app-router context, so every render test here needs this stub.
const { refreshMock } = vi.hoisted(() => ({ refreshMock: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: refreshMock, push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/chat',
  useSearchParams: () => new URLSearchParams(),
}));

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

describe('ChatPanel welcome card', () => {
  it('shows the onboarding welcome with example goals for a brand-new user', () => {
    render(wrap(<ChatPanel initial={[]} hasActiveGoal={false} />));
    expect(screen.getByText(messages.Chat.welcomeTitle)).toBeInTheDocument();
    const examples = screen.getAllByRole('button', { name: /./ });
    expect(examples.length).toBeGreaterThan(2);
  });

  it('clicking an example goal sends it immediately (optimistic user message, welcome card gone)', () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, body: null })));
    render(wrap(<ChatPanel initial={[]} hasActiveGoal={false} />));
    const chip = screen.getByRole('button', { name: messages.Chat.exampleGoal1 });
    fireEvent.click(chip);
    // The tap sends (no longer prefills): the goal appears as an optimistic user bubble and the
    // welcome card unmounts (items.length > 0).
    expect(screen.getByText(messages.Chat.exampleGoal1)).toBeInTheDocument();
    expect(screen.queryByText(messages.Chat.welcomeTitle)).not.toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it('does not show the welcome card when history exists', () => {
    render(
      wrap(<ChatPanel initial={[{ kind: 'user', text: 'hej' }]} hasActiveGoal={false} />),
    );
    expect(screen.queryByText(messages.Chat.welcomeTitle)).not.toBeInTheDocument();
  });

  it('does not show the onboarding welcome for an onboarded user with empty history', () => {
    render(wrap(<ChatPanel initial={[]} hasActiveGoal={true} />));
    expect(screen.queryByText(messages.Chat.welcomeTitle)).not.toBeInTheDocument();
  });
});

describe('ChatPanel stream', () => {
  afterEach(() => vi.unstubAllGlobals());

  function jsonResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // A turn-stream body carrying a single `final` event (the send_user_message reply), then a
  // terminal `end` so the resumable reader settles.
  function turnStreamResponse(finalText: string): Response {
    const enc = new TextEncoder();
    const body =
      `id: 1\ndata: ${JSON.stringify({ id: 1, type: 'final', payload: { type: 'final', text: finalText } })}\n\n` +
      `data: ${JSON.stringify({ type: 'end', payload: { status: 'done' } })}\n\n`;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(body));
        c.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }

  it('shows the final reply text (no interim) when the turn stream delivers a final', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/api/jobs/running')) return jsonResponse({ jobs: [] });
        if (url.includes('/api/chat/proactive')) return jsonResponse({ messages: [] });
        if (url.includes('/api/turns/')) return turnStreamResponse('Zacznij od rozgrzewki.');
        if (url.includes('/api/chat')) return jsonResponse({ turnId: 'turn-1' });
        throw new Error(`unexpected fetch ${url}`);
      }),
    );

    render(wrap(<ChatPanel initial={[]} hasActiveGoal={true} />));
    fireEvent.change(screen.getByPlaceholderText(messages.Chat.placeholder), {
      target: { value: 'co dalej?' },
    });
    fireEvent.submit(
      screen.getByRole('button', { name: messages.Chat.send }).closest('form')!,
    );

    await waitFor(() => expect(screen.getByText(/Zacznij od rozgrzewki\./)).toBeInTheDocument());
    // The reply lands only via `final` — there is no interim text from deltas.
    expect(screen.queryByText(/cicho myślę/)).not.toBeInTheDocument();
  });

  it('surfaces only the friendly error note when the send fails (no raw leak)', async () => {
    // The POST /api/chat rejects at the network layer (and the single retry rejects too), so
    // sendChat throws and send()'s catch shows the friendly note. The raw technical error
    // ("połączenie zerwane") must NOT leak to the user.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/api/jobs/running')) return jsonResponse({ jobs: [] });
        if (url.includes('/api/chat/proactive')) return jsonResponse({ messages: [] });
        if (url.includes('/api/chat')) throw new TypeError('połączenie zerwane');
        throw new Error(`unexpected fetch ${url}`);
      }),
    );

    render(wrap(<ChatPanel initial={[]} hasActiveGoal={true} />));
    fireEvent.change(screen.getByPlaceholderText(messages.Chat.placeholder), {
      target: { value: 'co dalej?' },
    });
    fireEvent.submit(
      screen.getByRole('button', { name: messages.Chat.send }).closest('form')!,
    );

    await waitFor(() =>
      expect(screen.getByText(/coś poszło nie tak z połączeniem/i)).toBeInTheDocument(),
    );
    expect(screen.queryByText(/połączenie zerwane/)).not.toBeInTheDocument();
    expect(screen.queryByText(/cicho myślę/)).not.toBeInTheDocument();
  });
});

describe('ChatPanel unread-badge sync', () => {
  afterEach(() => refreshMock.mockClear());

  // The unread badge lives in the shared AppLayout (a server component). Opening
  // /chat marks proactive messages read in the DB, but Next's partial rendering
  // does NOT re-render the shared layout on client navigation, so the badge would
  // stay stale. A router.refresh() re-runs the layout, clearing the badge.
  it('refreshes server components on mount when unread proactive messages were just cleared', () => {
    render(wrap(<ChatPanel initial={[]} hasActiveGoal clearedUnread />));
    expect(refreshMock).toHaveBeenCalledTimes(1);
  });

  it('does not refresh on mount when there was nothing unread to clear', () => {
    render(wrap(<ChatPanel initial={[]} hasActiveGoal clearedUnread={false} />));
    expect(refreshMock).not.toHaveBeenCalled();
  });
});
