import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { TodayList } from '@/ui/today/TodayList';
import type { PlanItemRow } from '@/ui/today/PlanItemCard';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const item: PlanItemRow = {
  id: 'a1b2c3d4-1111-4222-8333-444455556666',
  type: 'session',
  status: 'planned',
  planned: {
    title: 'Heavy Pull',
    blocks: [
      {
        name: 'Główna praca',
        exercises: [{ exercise_name: 'podciąganie', target: { sets: 1, reps: 5 } }],
      },
    ],
    estimated_duration_min: 45,
  },
};

const restItem: PlanItemRow = {
  id: 'b2c3d4e5-2222-4333-8444-555566667777',
  type: 'rest',
  status: 'planned',
  planned: { title: 'Dzień wolny', blocks: [], estimated_duration_min: 0 },
};

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

beforeEach(() => {
  // Never-resolving fetch keeps the first PATCH in flight when the second fires.
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('TodayList draft saves', () => {
  it('aborts the in-flight draft PATCH when a newer autosave fires for the same item', () => {
    vi.useFakeTimers();
    try {
      render(
        <NextIntlClientProvider locale="pl" messages={messages}>
          <TodayList items={[item]} />
        </NextIntlClientProvider>,
      );
      const reps = screen.getByPlaceholderText(messages.Today.colReps);
      // First autosave: edit → debounce elapses → PATCH in flight (never resolves).
      fireEvent.change(reps, { target: { value: '3' } });
      vi.advanceTimersByTime(700);
      // Second autosave for the same item must abort the first.
      fireEvent.change(reps, { target: { value: '4' } });
      vi.advanceTimersByTime(700);
      const calls = vi.mocked(fetch).mock.calls;
      expect(calls).toHaveLength(2);
      const firstSignal = (calls[0]![1] as RequestInit).signal as AbortSignal;
      const secondSignal = (calls[1]![1] as RequestInit).signal as AbortSignal;
      expect(firstSignal.aborted).toBe(true);
      expect(secondSignal.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('TodayList empty state', () => {
  it('renders an actionable CTA card linking to a pre-filled chat (not a dead-end paragraph)', () => {
    render(wrap(<TodayList items={[]} />));
    expect(screen.getByText(messages.Today.empty)).toBeInTheDocument();
    const link = screen.getByRole('link', { name: messages.Today.emptyCta });
    expect(link).toHaveAttribute(
      'href',
      `/chat?prefill=${encodeURIComponent(messages.Today.emptyPrefill)}`,
    );
  });

  it('renders plan-item cards (not the empty state) when items are present', () => {
    render(wrap(<TodayList items={[item]} />));
    expect(screen.getByText('Heavy Pull')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: messages.Today.emptyCta })).not.toBeInTheDocument();
  });

  it('renders a card for an intentional rest day (empty blocks), not the empty state', () => {
    render(wrap(<TodayList items={[restItem]} />));
    expect(screen.getByText('Dzień wolny')).toBeInTheDocument();
    // The card reads as a day off (A3 type label), and the empty-state CTA is absent.
    expect(screen.getByText(messages.Today.typeRest)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: messages.Today.emptyCta })).not.toBeInTheDocument();
  });
});
