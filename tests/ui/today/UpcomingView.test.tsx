import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { UpcomingView } from '@/ui/today/UpcomingView';
import type { PlanItemReadonlyRow } from '@/ui/plan/PlanItemReadonly';

const item: PlanItemReadonlyRow = {
  id: 'c3d4e5f6-3333-4444-8555-666677778888',
  type: 'work',
  status: 'planned',
  planned: {
    title: 'Pull A',
    blocks: [
      { name: 'Główna', exercises: [{ exercise_name: 'podciąganie', target: { sets: 3, reps: 5 } }] },
    ],
    estimated_duration_min: 30,
  },
};

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>{ui}</NextIntlClientProvider>
);

describe('UpcomingView', () => {
  it('renders the next-training banner (weekday + "za N dni") and the read-only session', () => {
    render(wrap(<UpcomingView item={item} date="2026-07-02" today="2026-06-29" />));
    // weekday is locale-formatted; assert the stable prefix + relative tail, not the exact word
    expect(screen.getByText(/Najbliższy trening: .+ · za 3 dni/)).toBeInTheDocument();
    expect(screen.getByText('Pull A')).toBeInTheDocument();
  });

  it('uses "jutro" for the next day', () => {
    render(wrap(<UpcomingView item={item} date="2026-06-30" today="2026-06-29" />));
    expect(screen.getByText(/Najbliższy trening: .+ · jutro/)).toBeInTheDocument();
  });
});
