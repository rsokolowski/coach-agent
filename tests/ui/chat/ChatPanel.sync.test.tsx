import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { ChatPanel } from '@/ui/chat/ChatPanel';

const { refreshMock } = vi.hoisted(() => ({ refreshMock: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: refreshMock, push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/chat',
  useSearchParams: () => new URLSearchParams(),
}));

// No running jobs — the composer lock + backstop are out of scope here.
vi.mock('@/ui/jobs/useRunningJobs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/ui/jobs/useRunningJobs')>()),
  useRunningJobs: () => ({ jobs: [], refetch: vi.fn() }),
}));

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

// Records the `after=` cursor each proactive poll uses so a test can assert it advanced.
const proactiveAfters: string[] = [];

beforeEach(() => {
  window.history.replaceState(null, '', '/chat');
  proactiveAfters.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (typeof url === 'string' && url.includes('/api/chat/history')) {
        return new Response(
          JSON.stringify({
            messages: [
              { role: 'user', content: 'witaj resync', metadata: null, source: null, createdAt: '2026-06-12T08:00:00.000Z' },
              { role: 'assistant', content: 'Odpowiedź trenera.', metadata: null, source: 'chat', createdAt: '2026-06-12T08:00:05.000Z' },
            ],
            activeTurnId: null,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (typeof url === 'string' && url.includes('/api/chat/proactive')) {
        const after = new URL(url, 'http://test.local').searchParams.get('after') ?? '';
        proactiveAfters.push(after);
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
  refreshMock.mockClear();
});

describe('ChatPanel — visibility thread re-sync', () => {
  it('fetches /api/chat/history on visible, updates the thread, and advances the proactive cursor', async () => {
    // A stale window: it only has the old user message; the coach reply is missing.
    render(
      wrap(
        <ChatPanel
          initial={[{ kind: 'user', text: 'witaj resync', createdAt: '2026-06-12T08:00:00.000Z' }]}
          hasActiveGoal
        />,
      ),
    );

    // The coach reply is not present yet.
    expect(screen.queryByText('Odpowiedź trenera.')).toBeNull();

    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    // The re-sync replaced the thread — the coach reply now shows.
    await waitFor(() => expect(screen.getByText('Odpowiedź trenera.')).toBeInTheDocument());

    // The proactive poller's cursor advanced to the newest re-synced row (else it would re-append
    // rows the replaced history already contains). A later proactive poll must use the new cursor.
    await waitFor(() => expect(proactiveAfters.length).toBeGreaterThan(0));
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(proactiveAfters).toContain('2026-06-12T08:00:05.000Z'));
  });
});
