import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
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

// Spy on the running-jobs poll's refetch handle so we can assert ChatPanel POKES it right after
// the durable reconcile ack resolves (FIX A — the poke that breaks the idle-backoff race so the
// just-committed pending comeback_turn is observed and the working→idle edge fires reliably).
const { refetchMock } = vi.hoisted(() => ({ refetchMock: vi.fn() }));
vi.mock('@/ui/jobs/useRunningJobs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/ui/jobs/useRunningJobs')>()),
  useRunningJobs: () => ({ jobs: [], refetch: refetchMock }),
}));

// Control the reconcile path: ackReconcile enqueues the background comeback_turn.
const { ackReconcileMock } = vi.hoisted(() => ({
  ackReconcileMock: vi.fn(),
}));
vi.mock('@/ui/chat/chatClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/ui/chat/chatClient')>()),
  ackReconcile: (...a: unknown[]) => ackReconcileMock(...a),
}));

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

function neverTerminalTurnStream(): Promise<Response> {
  // A 200 stream that never closes and never sends a terminal frame — the rehydrated in-flight
  // turn stays "in flight" so busyRef remains true for the duration of the test.
  const stream = new ReadableStream<Uint8Array>({ start() {} });
  return Promise.resolve(
    new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
  );
}

beforeEach(() => {
  window.history.replaceState(null, '', '/chat');
  // The proactive poller and the resumable turn stream may be hit by edges; stub both.
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (typeof url === 'string' && url.includes('/api/chat/proactive')) {
        return new Response(JSON.stringify({ messages: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (typeof url === 'string' && url.includes('/api/turns/')) return neverTerminalTurnStream();
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  refetchMock.mockReset();
  ackReconcileMock.mockReset();
  refreshMock.mockClear();
});

describe('ChatPanel — poke the running-jobs poll after the reconcile (FIX A)', () => {
  it('invokes refetchRunningJobs once the reconcile ack resolves', async () => {
    ackReconcileMock.mockResolvedValue({ turnId: 'comeback-1' });
    window.history.replaceState(null, '', '/chat?reconcile=1');

    render(wrap(<ChatPanel initial={[]} hasActiveGoal />));

    await waitFor(() => expect(ackReconcileMock).toHaveBeenCalledTimes(1));
    // After the ack resolves, the poll is poked so it observes the just-committed pending job.
    await waitFor(() => expect(refetchMock).toHaveBeenCalledTimes(1));
  });

  it('still acks the opener on a rehydrated reopen with an in-flight chat_turn (FIX B — not dropped by busyRef)', async () => {
    // Reopen rehydration: the loader resolved an in-flight chat_turn (initialActiveTurnId). The
    // hook's rehydration effect sets busyRef=true BEFORE ChatPanel's reconcile effect runs. The
    // durable runReconcile must NOT gate on busyRef (the opener serializes server-side), so the
    // ack must STILL fire — otherwise the opener is silently dropped (and ?reconcile is stripped,
    // so it never re-fires).
    ackReconcileMock.mockResolvedValue({ turnId: 'comeback-1' });
    window.history.replaceState(null, '', '/chat?reconcile=1');

    render(
      wrap(
        <ChatPanel
          initial={[{ kind: 'user', text: 'jaki mam plan' }]}
          hasActiveGoal
          initialActiveTurnId="turn-1"
        />,
      ),
    );

    // The in-flight turn locks the composer (busyRef true) — but the opener ack STILL fires.
    await waitFor(() => expect(ackReconcileMock).toHaveBeenCalledTimes(1));
    expect(ackReconcileMock).toHaveBeenCalledWith(false);
    // And the poke still runs after the ack resolves.
    await waitFor(() => expect(refetchMock).toHaveBeenCalledTimes(1));
  });
});
