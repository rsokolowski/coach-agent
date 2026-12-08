import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { PlanItemCard, type PlanItemRow } from '@/ui/today/PlanItemCard';
import type { PlannedPayload } from '@/server/agent/shapes';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider
    locale="pl"
    messages={{
      Today: {
        typeRest: 'odpoczynek',
        typeWork: 'trening',
        restDay: 'Dzień przerwy — nic do zalogowania.',
        noActual: 'Brak zapisanych danych.',
        skippedSession: 'Pominięte — nie trenowano',
        userNotes: 'Notatka do sesji (opcjonalna)',
        mood: 'Jak poszło?',
        moodGreat: 'super',
        moodOk: 'ok',
        moodBad: 'słabo',
        duration: 'Czas',
        autosaveHint: 'Zmiany zapisują się automatycznie.',
      },
      CloseDay: { cardTitle: '★', start: 'Zamknij' },
      Video: { openOnYouTube: 'YT', fallbackHeading: 'Wideo' },
    }}
  >
    {ui}
  </NextIntlClientProvider>
);

const restItem: PlanItemRow = {
  id: 'pi-rest',
  type: 'rest',
  status: 'planned',
  // A rest day legitimately has zero planned blocks (shapes.ts).
  planned: { title: 'Odpoczynek', blocks: [], estimated_duration_min: 0 } as PlannedPayload,
  actual: null,
};

describe('PlanItemCard — rest day (no planned blocks)', () => {
  it('shows a rest message instead of the autosaving session logger', () => {
    const onDraftSave = vi.fn();
    render(
      wrap(
        <PlanItemCard
          item={restItem}
          onLog={vi.fn()}
          onDraftSave={onDraftSave}
        />,
      ),
    );
    // The rest-day message renders...
    expect(screen.getByText('Dzień przerwy — nic do zalogowania.')).toBeInTheDocument();
    // ...and the session logger (which would autosave an empty `blocks: []` payload that the
    // server rejects with blocks.min(1)) does NOT render. Its session-notes field is a tell.
    expect(
      screen.queryByText('Notatka do sesji (opcjonalna)'),
    ).not.toBeInTheDocument();
  });
});
