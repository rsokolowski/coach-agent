import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { ChatPanel } from '@/ui/chat/ChatPanel';
import type { ChatItem } from '@/ui/chat/chatClient';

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

// Captures every POST /api/chat body; /api/jobs/running returns no jobs (composer never locked
// by a poll), /api/chat answers a JSON {turnId} ack and the turn stream a terminal `final` so a
// footer submit settles cleanly.
const chatBodies: string[] = [];

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function turnStreamResponse() {
  const enc = new TextEncoder();
  const body =
    `id: 1\ndata: ${JSON.stringify({ id: 1, type: 'final', payload: { type: 'final', text: 'ok' } })}\n\n` +
    `data: ${JSON.stringify({ type: 'end', payload: { status: 'done' } })}\n\n`;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode(body));
      c.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

beforeEach(() => {
  chatBodies.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (typeof url === 'string' && url.includes('/api/jobs/running')) {
        return jsonResponse({ jobs: [] });
      }
      if (typeof url === 'string' && url.includes('/api/chat/proactive')) {
        return jsonResponse({ messages: [] });
      }
      if (typeof url === 'string' && url.includes('/api/turns/')) {
        return turnStreamResponse();
      }
      if (typeof url === 'string' && url.includes('/api/chat')) {
        if (typeof init?.body === 'string') chatBodies.push(init.body);
        return jsonResponse({ turnId: 'turn-1' });
      }
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  refreshMock.mockClear();
});

const singleSelectForm: ChatItem = {
  kind: 'assistant',
  text: 'Jak poszło?',
  toolChips: [],
  form: {
    questions: [
      {
        type: 'single_select',
        key: 'felt',
        question: 'Jak czułeś?',
        options: [
          { value: 'great', label: 'Super' },
          { value: 'good', label: 'Dobrze' },
        ],
      },
    ],
  },
  createdAt: new Date().toISOString(),
};

const footerSubmit = () => screen.getByRole('button', { name: messages.Chat.submit });
const placeholder = () => screen.queryByPlaceholderText(messages.Chat.placeholder);

describe('ChatPanel pinned form footer', () => {
  it('renders the footer submit (not an inline form button) and hides the composer when a form is pending', () => {
    render(wrap(<ChatPanel initial={[singleSelectForm]} hasActiveGoal />));

    // Exactly one "Wyślij odpowiedzi" button — the footer one; the inline form button is hidden.
    expect(screen.getAllByRole('button', { name: messages.Chat.submit })).toHaveLength(1);
    // The composer stays mounted (owns attachment state + a window drag/drop guard) but is hidden
    // behind the footer until the "write instead" toggle is opened.
    expect(placeholder()).not.toBeVisible();
    expect(screen.getByRole('button', { name: messages.Chat.formWriteInstead })).toBeInTheDocument();
    // The form's fields still render inline in the thread.
    expect(screen.getByText('Jak czułeś?')).toBeInTheDocument();
  });

  it('reveals the normal composer when the "napisz wiadomość" toggle is clicked', () => {
    render(wrap(<ChatPanel initial={[singleSelectForm]} hasActiveGoal />));

    expect(placeholder()).not.toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: messages.Chat.formWriteInstead }));
    expect(placeholder()).toBeVisible();
  });

  it('renders the plain composer (no footer) when there is no pending form', () => {
    render(
      wrap(<ChatPanel initial={[{ kind: 'user', text: 'hej' }]} hasActiveGoal />),
    );

    expect(placeholder()).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: messages.Chat.submit })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: messages.Chat.formWriteInstead }),
    ).not.toBeInTheDocument();
  });

  it('keeps the inline form button (no footer) for an answered/historical form not last in the thread', () => {
    render(
      wrap(
        <ChatPanel
          initial={[singleSelectForm, { kind: 'user', text: 'Super' }]}
          hasActiveGoal
        />,
      ),
    );

    // The trailing user item makes the form no longer pending → composer renders, and the form
    // keeps its OWN inline submit button (pinned=false → identical to historical behavior).
    expect(placeholder()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: messages.Chat.submit })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: messages.Chat.formWriteInstead }),
    ).not.toBeInTheDocument();
  });

  it('disables the footer submit until the form can submit, then enables it', async () => {
    render(wrap(<ChatPanel initial={[singleSelectForm]} hasActiveGoal />));

    // No answer yet → disabled (the reported handle starts with canSubmit=false).
    await waitFor(() => expect(footerSubmit()).toBeDisabled());
    fireEvent.click(screen.getByLabelText('Super'));
    await waitFor(() => expect(footerSubmit()).toBeEnabled());
  });

  it('submits the pending form via the footer button (answers flow through onSubmitForm → send)', async () => {
    render(wrap(<ChatPanel initial={[singleSelectForm]} hasActiveGoal />));

    fireEvent.click(screen.getByLabelText('Super'));
    await waitFor(() => expect(footerSubmit()).toBeEnabled());
    fireEvent.click(footerSubmit());

    // The footer's stable handle fired the form's submit → a POST /api/chat carrying the answer.
    await waitFor(() => expect(chatBodies.length).toBeGreaterThan(0));
    const body = chatBodies[0]!;
    expect(body).toContain('felt');
    expect(body).toContain('great');
  });
});
