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

// Control the durable ack and stub the turn stream; keep applyEvent real.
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

// By role, not placeholder: the composer's placeholder swaps to the busy variant while locked,
// so a placeholder lookup would stop finding the input mid-turn.
const input = () => screen.getByRole('textbox') as HTMLInputElement;
const sendBtn = () => screen.getByRole('button', { name: messages.Chat.send });

// The running-jobs poll hits /api/jobs/running. `runningRef.current` is the jobs array the
// stubbed fetch returns each tick — mutate it to simulate the poll seeing / clearing a
// chat_turn. The turn stream (/api/turns/...) hangs (never terminal) unless overridden, so
// the ONLY thing that can unlock the composer in the stuck case is the poll backstop.
const runningRef: { current: { id: string; type: string; date: string | null }[] } = {
  current: [],
};
// Counts poll reads that returned a chat_turn — lets a test wait until the poll has actually
// propagated the running chat_turn before clearing it (deterministic, no fragile sleeps).
let chatTurnPollReads = 0;
let turnStreamImpl: (url: string) => Promise<Response>;

function neverTerminalTurnStream(): Promise<Response> {
  // A 200 stream that never closes and never sends a terminal frame.
  const stream = new ReadableStream<Uint8Array>({ start() {} });
  return Promise.resolve(
    new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
  );
}

beforeEach(() => {
  runningRef.current = [];
  chatTurnPollReads = 0;
  turnStreamImpl = () => neverTerminalTurnStream();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (typeof url === 'string' && url.includes('/api/jobs/running')) {
        if (runningRef.current.some((j) => j.type === 'chat_turn')) chatTurnPollReads += 1;
        return new Response(JSON.stringify({ jobs: runningRef.current }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (typeof url === 'string' && url.includes('/api/turns/')) return turnStreamImpl(url);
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

describe('ChatPanel — composer lock from the running-turn poll (D2 backstop)', () => {
  it('unlocks the composer when the poll clears the chat_turn even if the stream never terminates', async () => {
    sendChatMock.mockResolvedValue({ kind: 'turn', turnId: 'turn-1' });
    // Use a faster poll so the test doesn't wait the 5 s default, and a short backstop grace so
    // the genuinely-stuck-turn unlock (stream never terminates) doesn't wait the 6 s default.
    render(
      wrap(<ChatPanel initial={[]} hasActiveGoal pollMs={20} idlePollMs={20} backstopGraceMs={20} />),
    );

    fireEvent.change(input(), { target: { value: 'utknięta tura' } });
    fireEvent.submit(sendBtn().closest('form')!);

    // The send was acked → busy locks the composer (fast path) and the stream is hanging.
    await waitFor(() => expect(input()).toBeDisabled());

    // The poll now reports the chat_turn running. Wait until the poll has actually returned it
    // (so the component observed it: pill shows, pollSawChatTurn latched) — deterministic, not
    // a sleep.
    runningRef.current = [{ id: 'turn-1', type: 'chat_turn', date: null }];
    await waitFor(() => expect(chatTurnPollReads).toBeGreaterThan(0), { timeout: 2000 });
    // A live chat_turn shows ONLY in-bubble (its neutral pre-activity "reading" label, before any
    // provider pulse), never in the bottom strip — so assert the in-bubble working card, and that
    // the strip's static text is absent.
    await waitFor(
      () => expect(screen.getByText(messages.Chat.workingReading)).toBeInTheDocument(),
      { timeout: 2000 },
    );
    expect(screen.queryByText(messages.Chat.trainerWorking)).not.toBeInTheDocument();
    expect(input()).toBeDisabled();

    // The poll now reports NO running chat_turn (the turn finished server-side) while the
    // client stream is still hung (no terminal frame). The backstop must unlock the composer
    // even though `busy` is still stuck true (no terminal frame ever arrived).
    runningRef.current = [];
    await waitFor(() => expect(input()).not.toBeDisabled(), { timeout: 2000 });
  });

  it('does not force-fail turn N+1 before the poll has observed it (stale-latch regression)', async () => {
    // turn-1 completes cleanly (final + done); turn-2 hangs (genuinely in-flight, no terminal).
    turnStreamImpl = (url: string) => {
      if (url.includes('turn-1')) {
        const enc = new TextEncoder();
        const frames =
          `id: 1\ndata: ${JSON.stringify({ id: 1, type: 'final', payload: { type: 'final', text: 'Plan jeden.' } })}\n\n` +
          `data: ${JSON.stringify({ type: 'end', payload: { status: 'done' } })}\n\n`;
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode(frames));
            c.close();
          },
        });
        return Promise.resolve(
          new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
        );
      }
      return neverTerminalTurnStream();
    };
    sendChatMock
      .mockResolvedValueOnce({ kind: 'turn', turnId: 'turn-1' })
      .mockResolvedValueOnce({ kind: 'turn', turnId: 'turn-2' });
    render(
      wrap(<ChatPanel initial={[]} hasActiveGoal pollMs={20} idlePollMs={20} backstopGraceMs={40} />),
    );

    // Turn 1: send → poll observes it running → it completes (final + done) → composer unlocks.
    fireEvent.change(input(), { target: { value: 'pierwsza' } });
    fireEvent.submit(sendBtn().closest('form')!);
    runningRef.current = [{ id: 'turn-1', type: 'chat_turn', date: null }];
    await waitFor(() => expect(chatTurnPollReads).toBeGreaterThan(0), { timeout: 2000 });
    await waitFor(() => expect(screen.getByText('Plan jeden.')).toBeInTheDocument(), { timeout: 2000 });
    runningRef.current = []; // turn-1 gone server-side
    await waitFor(() => expect(input()).not.toBeDisabled(), { timeout: 2000 });

    // Turn 2: sent while the idle-cadence poll has NOT yet observed it (the stale-latch window).
    // On the OLD code, turn-1's leftover `pollSawChatTurn` latch would immediately force-fail turn-2.
    fireEvent.change(input(), { target: { value: 'druga' } });
    fireEvent.submit(sendBtn().closest('form')!);
    await waitFor(() => expect(input()).toBeDisabled(), { timeout: 2000 });

    // Wait well past the 40 ms grace: turn-2 must NOT be force-failed (no error notice / retry),
    // and the composer stays locked because turn-2 is genuinely still in flight.
    await new Promise((r) => setTimeout(r, 150));
    expect(screen.queryByText(messages.Chat.turnFailed)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: messages.Chat.turnRetry })).not.toBeInTheDocument();
    expect(input()).toBeDisabled();
  });

});

describe('ChatPanel — reject preserves the typed text (D2 §6.4)', () => {
  it('restores the typed text to the composer on a 409 busy reject + shows the busy hint', async () => {
    sendChatMock.mockResolvedValue({ kind: 'rejected-busy' });
    render(wrap(<ChatPanel initial={[]} hasActiveGoal pollMs={20} idlePollMs={20} />));

    fireEvent.change(input(), { target: { value: 'nie gub tego tekstu' } });
    fireEvent.submit(sendBtn().closest('form')!);

    // The busy hint appears and the typed text is restored to the input (not lost).
    await waitFor(() =>
      expect(screen.getByText(messages.Chat.trainerBusy)).toBeInTheDocument(),
    );
    expect(input()).toHaveValue('nie gub tego tekstu');
  });
});
