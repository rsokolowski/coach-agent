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

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

// `runningRef.current` is what /api/jobs/running returns each tick. The bottom strip (Task 4)
// renders `running` jobs; the queue list (Task 5) renders `pending` ones.
type Job = { id: string; type: string; date: string | null; status: 'pending' | 'running' };
const runningRef: { current: Job[] } = { current: [] };

beforeEach(() => {
  runningRef.current = [];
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

describe('ChatPanel — queue list (#2)', () => {
  it('renders "W kolejce:" with the PENDING jobs as neutral noun-style labels, not the running one', async () => {
    runningRef.current = [
      // The one RUNNING job — belongs to the Task-4 strip, NOT the queue.
      { id: 'cd-running', type: 'close_day', date: '2026-06-25', status: 'running' },
      // Two PENDING jobs — these are what the queue lists.
      { id: 'cd-pending', type: 'close_day', date: '2026-06-26', status: 'pending' },
      { id: 'cb-pending', type: 'comeback_turn', date: null, status: 'pending' },
    ];
    render(wrap(<ChatPanel initial={[]} hasActiveGoal pollMs={20} idlePollMs={20} />));

    // The queue heading appears.
    await waitFor(() =>
      expect(screen.getByText(messages.Chat.queueHeading)).toBeInTheDocument(),
    );

    // Both pending jobs render their neutral noun-style queue labels.
    const pendingCloseDay = messages.Chat.queueCloseDay.replace('{date}', '26.06');
    expect(screen.getByText(pendingCloseDay)).toBeInTheDocument();
    expect(screen.getByText(messages.Chat.queueComeback)).toBeInTheDocument();

    // The RUNNING job's QUEUE label (for its 25.06 date) is NOT listed — it lives in the strip.
    const runningAsQueue = messages.Chat.queueCloseDay.replace('{date}', '25.06');
    expect(screen.queryByText(runningAsQueue)).not.toBeInTheDocument();
  });

  it('does NOT leak a pending chat_turn into the queue (only background jobs reach it)', async () => {
    runningRef.current = [
      // The user's own in-flight chat_turn, briefly pending in the ack→claim window.
      // It must NEVER reach the queue — it's the live in-bubble turn, not a background job.
      { id: 'ct-pending', type: 'chat_turn', date: null, status: 'pending' },
      // A legitimate background pending job alongside it — this one SHOULD appear.
      { id: 'cb-pending', type: 'comeback_turn', date: null, status: 'pending' },
    ];
    render(wrap(<ChatPanel initial={[]} hasActiveGoal pollMs={20} idlePollMs={20} />));

    // The legitimate background job surfaces in the queue.
    await waitFor(() =>
      expect(screen.getByText(messages.Chat.queueComeback)).toBeInTheDocument(),
    );

    // The pending chat_turn produced NO queue entry — `queueLabel` would otherwise fall
    // through to the default branch and mislabel it "zamknięcie dnia".
    expect(screen.queryByText(messages.Chat.queueCloseDayNoDate)).not.toBeInTheDocument();
    // The queue list holds exactly the one legitimate background job.
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });

  it('does NOT render the queue block when there are no pending jobs', async () => {
    runningRef.current = [
      { id: 'cd-running', type: 'close_day', date: '2026-06-25', status: 'running' },
    ];
    render(wrap(<ChatPanel initial={[]} hasActiveGoal pollMs={20} idlePollMs={20} />));

    // Wait for the running strip so the poll has resolved, then assert no queue heading.
    const stripLabel = messages.Chat.workingCloseDay.replace('{date}', '25.06');
    await waitFor(() => expect(screen.getByText(stripLabel)).toBeInTheDocument());
    expect(screen.queryByText(messages.Chat.queueHeading)).not.toBeInTheDocument();
  });
});
