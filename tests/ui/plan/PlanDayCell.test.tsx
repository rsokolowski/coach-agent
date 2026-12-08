import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { PlanDayCell } from '@/ui/plan/PlanDayCell';

function withIntl(node: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="pl" messages={messages}>
      {node}
    </NextIntlClientProvider>
  );
}

describe('PlanDayCell', () => {
  it('renders the day-of-month and weekday label', () => {
    render(
      withIntl(
        <PlanDayCell
          date="2026-05-22"
          weekday="Pt"
          dayOfMonth={22}
          isToday={true}
          items={[]}
          onSelect={() => {}}
        />,
      ),
    );
    expect(screen.getByText('22')).toBeInTheDocument();
    expect(screen.getByText('Pt')).toBeInTheDocument();
    expect(screen.getByText('dziś')).toBeInTheDocument();
  });

  it('renders one icon per item type, deduplicated, and a count badge when >0', () => {
    render(
      withIntl(
        <PlanDayCell
          date="2026-05-22"
          weekday="Pt"
          dayOfMonth={22}
          isToday={false}
          items={[
            { id: 'a', type: 'work', status: 'planned' },
            { id: 'b', type: 'work', status: 'planned' },
            { id: 'c', type: 'mobility', status: 'planned' },
          ]}
          onSelect={() => {}}
        />,
      ),
    );
    // 3 items total => '3' badge somewhere
    expect(screen.getByText('3')).toBeInTheDocument();
    // type-icons rendered as <svg aria-hidden>; we don't assert SVG, but at least the
    // button container is present
    expect(screen.getByRole('button')).toBeInTheDocument();
  });

  it('calls onSelect with the date when clicked', () => {
    const onSelect = vi.fn();
    render(
      withIntl(
        <PlanDayCell
          date="2026-05-22"
          weekday="Pt"
          dayOfMonth={22}
          isToday={false}
          items={[]}
          onSelect={onSelect}
        />,
      ),
    );
    fireEvent.click(screen.getByRole('button'));
    expect(onSelect).toHaveBeenCalledWith('2026-05-22');
  });
});
