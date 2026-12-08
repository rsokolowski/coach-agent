import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';

const send = vi.fn().mockResolvedValue('sent');

// Mock the stream hook so `send` is directly observable (the welcome chips must call it on tap).
// Shape mirrors what ChatPanel destructures from useChatStream.
vi.mock('@/ui/chat/useChatStream', () => ({
  useChatStream: () => ({
    items: [],
    busy: false,
    busyRejected: false,
    durableTurnActive: false,
    send,
    submitForm: vi.fn(),
    appendProactive: vi.fn(),
    runReconcile: vi.fn(),
    forceSettleTurn: vi.fn(),
    retryFailedTurn: vi.fn(),
  }),
}));

// next/navigation throws outside an app-router context.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/chat',
  useSearchParams: () => new URLSearchParams(),
}));

import { ChatPanel } from '@/ui/chat/ChatPanel';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

describe('ChatPanel welcome chips', () => {
  it('sends the example goal immediately when a chip is tapped', () => {
    render(
      wrap(
        <ChatPanel
          initial={[]}
          hasActiveGoal={false}
          vapidPublicKey=""
          notifyMuted={false}
        />,
      ),
    );

    fireEvent.click(screen.getByRole('button', { name: messages.Chat.exampleGoal1 }));
    expect(send).toHaveBeenCalledWith(messages.Chat.exampleGoal1);
  });

  it('shows the goal-oriented composer placeholder during onboarding (no active goal)', () => {
    render(
      wrap(
        <ChatPanel
          initial={[]}
          hasActiveGoal={false}
          vapidPublicKey=""
          notifyMuted={false}
        />,
      ),
    );
    expect(
      screen.getByPlaceholderText(messages.Chat.placeholderOnboarding),
    ).toBeInTheDocument();
  });

  it('shows the generic composer placeholder once a goal is active', () => {
    render(
      wrap(
        <ChatPanel
          initial={[]}
          hasActiveGoal={true}
          vapidPublicKey=""
          notifyMuted={false}
        />,
      ),
    );
    expect(screen.getByPlaceholderText(messages.Chat.placeholder)).toBeInTheDocument();
    expect(
      screen.queryByPlaceholderText(messages.Chat.placeholderOnboarding),
    ).not.toBeInTheDocument();
  });
});
