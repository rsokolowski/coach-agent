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

// `runningRef.current` is what /api/jobs/running returns each tick — the bottom strip and the
// composer lock derive from it. The turn stream (/api/turns/...) hangs (never terminal) so a
// seeded chat_turn stays "running" for the whole test (Case B's in-bubble card).
type Job = { id: string; type: string; date: string | null; status: 'pending' | 'running' };
const runningRef: { current: Job[] } = { current: [] };

function neverTerminalTurnStream(): Promise<Response> {
  const stream = new ReadableStream<Uint8Array>({ start() {} });
  return Promise.resolve(
    new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
  );
}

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
      if (typeof url === 'string' && url.includes('/api/turns/')) return neverTerminalTurnStream();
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

describe('ChatPanel — background-activity strip (#1, #4)', () => {
  it('Case A: a running close_day shows its neutral DD.MM strip label (exactly one bottom surface)', async () => {
    runningRef.current = [
      { id: 'cd-1', type: 'close_day', date: '2026-06-25', status: 'running' },
    ];
    render(wrap(<ChatPanel initial={[]} hasActiveGoal pollMs={20} idlePollMs={20} />));

    const expected = messages.Chat.workingCloseDay.replace('{date}', '25.06');
    await waitFor(() => expect(screen.getByText(expected)).toBeInTheDocument());

    // The retired static strip ("Trener pracuje nad wiadomością...") must NOT also render.
    expect(screen.queryByText(messages.Chat.trainerWorking)).not.toBeInTheDocument();
    // And there is exactly one bottom working surface — the close_day strip.
    expect(screen.getAllByText(expected)).toHaveLength(1);
  });

  it('Case B: a running chat_turn shows the in-bubble card only — NO bottom strip', async () => {
    // A chat_turn that the poll reports running. The in-bubble working card comes from the
    // seeded initialActiveTurnId (rehydration appends a streaming empty bubble).
    runningRef.current = [{ id: 'turn-1', type: 'chat_turn', date: null, status: 'running' }];
    render(
      wrap(
        <ChatPanel
          initial={[{ kind: 'user', text: 'co dalej?', createdAt: new Date().toISOString() }]}
          hasActiveGoal
          initialActiveTurnId="turn-1"
          pollMs={20}
          idlePollMs={20}
        />,
      ),
    );

    // The in-bubble working card renders the pre-activity "reading" phrase (no pulse seeded).
    await waitFor(() => expect(screen.getByText(messages.Chat.workingReading)).toBeInTheDocument());

    // chat_turn is in-bubble only: none of the background strip labels render at the bottom,
    // and the retired static strip is gone too.
    expect(screen.queryByText(messages.Chat.trainerWorking)).not.toBeInTheDocument();
    expect(screen.queryByText(messages.Chat.workingComeback)).not.toBeInTheDocument();
    expect(
      screen.queryByText(messages.Chat.workingCloseDayNoDate),
    ).not.toBeInTheDocument();
    // The in-bubble phrase appears once — only in the bubble, not duplicated in a strip.
    expect(screen.getAllByText(messages.Chat.workingReading)).toHaveLength(1);
  });

  it('Case C: a running comeback_turn shows the NEUTRAL "uzupełnia zaległe dni" strip', async () => {
    runningRef.current = [
      { id: 'cb-1', type: 'comeback_turn', date: null, status: 'running' },
    ];
    render(wrap(<ChatPanel initial={[]} hasActiveGoal pollMs={20} idlePollMs={20} />));

    await waitFor(() =>
      expect(screen.getByText(messages.Chat.workingComeback)).toBeInTheDocument(),
    );
    // Neutral: no break/return wording leaks into the rendered strip.
    const strip = screen.getByText(messages.Chat.workingComeback);
    const lower = strip.textContent!.toLowerCase();
    for (const banned of ['przerw', 'powrót', 'powrot', 'comeback']) {
      expect(lower).not.toContain(banned);
    }
    expect(screen.queryByText(messages.Chat.trainerWorking)).not.toBeInTheDocument();
  });
});
