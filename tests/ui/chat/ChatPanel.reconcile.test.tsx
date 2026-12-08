import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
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

// Control the reconcile path: ackReconcile enqueues the background comeback_turn. Keep
// applyEvent/sendChat etc. real (we never send a chat message here).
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

const input = () => screen.getByPlaceholderText(messages.Chat.placeholder) as HTMLInputElement;

// The running-jobs poll hits /api/jobs/running; the proactive poller hits /api/chat/proactive.
// `runningRef.current` is the jobs array the stubbed fetch returns each tick.
const runningRef: { current: { id: string; type: string; date: string | null; status: string }[] } = {
  current: [],
};
let proactiveMessages: { content: string; createdAt: string; metadata?: unknown }[] = [];

beforeEach(() => {
  runningRef.current = [];
  proactiveMessages = [];
  // The ChatPanel mount effect reads window.location.search for ?reconcile; set it per-test.
  window.history.replaceState(null, '', '/chat');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (typeof url === 'string' && url.includes('/api/jobs/running')) {
        return new Response(JSON.stringify({ jobs: runningRef.current }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (typeof url === 'string' && url.includes('/api/chat/proactive')) {
        return new Response(JSON.stringify({ messages: proactiveMessages }), {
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
  ackReconcileMock.mockReset();
  refreshMock.mockClear();
});

describe('ChatPanel — background opener reconcile', () => {
  it('acks the reconcile (POST) without a placeholder bubble or composer lock — it is a background turn', async () => {
    ackReconcileMock.mockResolvedValue({ turnId: 'comeback-1' });
    window.history.replaceState(null, '', '/chat?reconcile=1');

    render(wrap(<ChatPanel initial={[]} hasActiveGoal pollMs={20} idlePollMs={20} />));

    // The ack fired (fire-and-forget), and with the generic opener `resume=false`.
    await waitFor(() => expect(ackReconcileMock).toHaveBeenCalledTimes(1));
    expect(ackReconcileMock).toHaveBeenCalledWith(false);

    // No placeholder/working bubble was appended (the message arrives later via the poller),
    // and the composer is NOT locked (a background turn doesn't lock the user's input).
    await waitFor(() => expect(input()).not.toBeDisabled());
    expect(screen.queryByText(messages.Chat.trainerWorking)).not.toBeInTheDocument();
    // No opener bubble was rendered in-request — the thread shows nothing until the poller
    // delivers the message later (the empty-state welcome card is the only content).
    expect(screen.queryByText('Witaj z powrotem!')).not.toBeInTheDocument();
  });

  it('passes resume=true through for the goal-aware resume opener', async () => {
    ackReconcileMock.mockResolvedValue({ turnId: 'comeback-2' });
    window.history.replaceState(null, '', '/chat?reconcile=resume');

    render(wrap(<ChatPanel initial={[]} hasActiveGoal pollMs={20} idlePollMs={20} />));

    await waitFor(() => expect(ackReconcileMock).toHaveBeenCalledTimes(1));
    expect(ackReconcileMock).toHaveBeenCalledWith(true);
  });

  it('is a no-op when the ack reports { skipped: true } (no opener due)', async () => {
    ackReconcileMock.mockResolvedValue({ skipped: true });
    window.history.replaceState(null, '', '/chat?reconcile=1');

    render(wrap(<ChatPanel initial={[]} hasActiveGoal pollMs={20} idlePollMs={20} />));

    await waitFor(() => expect(ackReconcileMock).toHaveBeenCalledTimes(1));
    // Nothing appended, composer free.
    await waitFor(() => expect(input()).not.toBeDisabled());
    expect(screen.queryByText(messages.Chat.trainerWorking)).not.toBeInTheDocument();
  });
});

describe('ChatPanel — working tracks a background comeback_turn (#5 poller fire edge)', () => {
  it('shows the trainer-working indicator when a comeback_turn is running', async () => {
    runningRef.current = [{ id: 'c1', type: 'comeback_turn', date: null, status: 'running' }];

    render(wrap(<ChatPanel initial={[]} hasActiveGoal pollMs={20} idlePollMs={20} />));

    // The running-jobs poll reports the comeback_turn → the background strip renders its
    // neutral label ("uzupełnia zaległe dni", never break/return wording).
    await waitFor(
      () => expect(screen.getByText(messages.Chat.workingComeback)).toBeInTheDocument(),
      { timeout: 2000 },
    );
  });

  it('fetches new proactive messages on the comeback_turn working→idle edge', async () => {
    // The opener finished: the poll first reports the comeback_turn running, then clears it.
    // The working→idle edge must fire fetchNewProactive, which delivers the opener message.
    runningRef.current = [{ id: 'c1', type: 'comeback_turn', date: null, status: 'running' }];
    proactiveMessages = [
      { content: 'Witaj z powrotem! Co się działo?', createdAt: '2026-06-28T10:00:00.000Z' },
    ];

    render(wrap(<ChatPanel initial={[]} hasActiveGoal pollMs={20} idlePollMs={20} />));

    // Wait until the background strip is up (poll saw the comeback_turn).
    await waitFor(
      () => expect(screen.getByText(messages.Chat.workingComeback)).toBeInTheDocument(),
      { timeout: 2000 },
    );
    // The turn finishes server-side → poll clears it → working→idle edge → fetchNewProactive.
    runningRef.current = [];
    await waitFor(() => expect(screen.getByText('Witaj z powrotem! Co się działo?')).toBeInTheDocument(), {
      timeout: 2000,
    });
  });
});
