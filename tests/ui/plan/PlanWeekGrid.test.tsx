import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { PlanWeekGrid, type PlanGridItem } from '@/ui/plan/PlanWeekGrid';

function withIntl(node: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="pl" messages={messages}>
      {node}
    </NextIntlClientProvider>
  );
}

describe('PlanWeekGrid', () => {
  it('renders 6 week rows × 7 day cells = 42 day buttons', () => {
    const items: PlanGridItem[] = [];
    render(
      withIntl(
        <PlanWeekGrid
          today="2026-05-22"
          weeks={6}
          weeksBefore={2}
          items={items}
        />,
      ),
    );
    const buttons = screen.getAllByRole('button');
    // 42 day-cells (no other buttons in the grid itself; the drawer isn't open)
    expect(buttons.length).toBe(42);
  });

  it('marks today with the "dziś" pill', () => {
    render(
      withIntl(
        <PlanWeekGrid today="2026-05-22" weeks={6} weeksBefore={2} items={[]} />,
      ),
    );
    expect(screen.getAllByText('dziś').length).toBe(1);
  });

  it('opens drawer when a day cell is clicked and shows the items for that day', () => {
    const items: PlanGridItem[] = [
      {
        id: 'pi-1',
        plannedDate: '2026-05-22',
        type: 'work',
        status: 'planned',
        planned: {
          title: 'Pull A',
          blocks: [{ name: 'Główna', exercises: [{ exercise_name: 'podciąganie', target: { sets: 3, reps: 5 } }] }],
          estimated_duration_min: 30,
        },
      },
    ];
    render(
      withIntl(
        <PlanWeekGrid today="2026-05-22" weeks={6} weeksBefore={2} items={items} />,
      ),
    );

    // Today's cell is the one with "dziś"; click its containing button
    const todayPill = screen.getByText('dziś');
    const todayButton = todayPill.closest('button');
    expect(todayButton).not.toBeNull();
    fireEvent.click(todayButton!);

    // Drawer opens — date heading present, item title visible
    expect(screen.getByText('2026-05-22')).toBeInTheDocument();
    expect(screen.getByText('Pull A')).toBeInTheDocument();
  });

  // jsdom doesn't implement scrollIntoView, so the component's `typeof ... === 'function'`
  // guard normally skips it. Stub it so we can assert whether the mount effect fires.
  describe('current-week auto-scroll on mount', () => {
    let scrollSpy: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      scrollSpy = vi.fn();
      // @ts-expect-error jsdom lacks scrollIntoView; install a stub for the spy.
      Element.prototype.scrollIntoView = scrollSpy;
    });
    afterEach(() => {
      // @ts-expect-error restore the missing method
      delete Element.prototype.scrollIntoView;
    });

    it('scrolls the current week into view by default', () => {
      render(
        withIntl(<PlanWeekGrid today="2026-05-22" weeks={6} weeksBefore={2} items={[]} />),
      );
      expect(scrollSpy).toHaveBeenCalledTimes(1);
      expect(scrollSpy).toHaveBeenCalledWith(expect.objectContaining({ block: 'center' }));
    });

    it('does not scroll when scrollToCurrentWeek is false (embedded mockup case)', () => {
      render(
        withIntl(
          <PlanWeekGrid
            today="2026-05-22"
            weeks={6}
            weeksBefore={2}
            items={[]}
            scrollToCurrentWeek={false}
          />,
        ),
      );
      expect(scrollSpy).not.toHaveBeenCalled();
    });
  });

  it('shows the day summary in the drawer when one exists for the selected date', () => {
    render(
      withIntl(
        <PlanWeekGrid
          today="2026-05-22"
          weeks={6}
          weeksBefore={2}
          items={[]}
          summariesByDate={{ '2026-05-22': '**Solidny dzień.** Jutro lżej.' }}
        />,
      ),
    );
    fireEvent.click(screen.getByText('dziś').closest('button')!);
    expect(screen.getByText('Komentarz trenera')).toBeInTheDocument();
    expect(screen.getByText('Solidny dzień.')).toBeInTheDocument();
  });
});
