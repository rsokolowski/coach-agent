import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { ChatThread } from '@/ui/chat/ChatThread';
import type { ChatItem } from '@/ui/chat/chatClient';

const items: ChatItem[] = [
  { kind: 'user', text: 'hej', createdAt: '2026-06-11T18:25:00.000Z' },
  { kind: 'assistant', text: 'cześć', toolChips: [], createdAt: '2026-06-11T18:26:00.000Z' },
  { kind: 'user', text: 'dzień dobry', createdAt: '2026-06-12T06:05:00.000Z' },
];

describe('chat timestamps', () => {
  it('renders a date divider on day change and HH:MM per message (Europe/Warsaw)', () => {
    render(
      <NextIntlClientProvider locale="pl" messages={messages}>
        <ChatThread items={items} busy={false} onSubmitForm={vi.fn()} />
      </NextIntlClientProvider>,
    );
    // 18:25 UTC = 20:25 in Europe/Warsaw (CEST)
    expect(screen.getByText('20:25')).toBeInTheDocument();
    expect(screen.getByText('08:05')).toBeInTheDocument();
    // Divider for each day present in the thread (11 and 12 June)
    expect(screen.getByText(/czwartek, 11 czerwca/i)).toBeInTheDocument();
    expect(screen.getByText(/piątek, 12 czerwca/i)).toBeInTheDocument();
  });
});
