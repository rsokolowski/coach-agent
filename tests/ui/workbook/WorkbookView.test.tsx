import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { WorkbookView } from '@/ui/workbook/WorkbookView';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider
    locale="pl"
    messages={{ Workbook: { title: 'Notatnik', empty: 'pusto', updatedAt: 'Aktualizowano' } }}
  >
    {ui}
  </NextIntlClientProvider>
);

describe('WorkbookView', () => {
  it('renders empty state when markdown is empty', () => {
    render(wrap(<WorkbookView markdown="" updatedAt={null} />));
    expect(screen.getByText('pusto')).toBeInTheDocument();
  });

  it('renders headings and paragraphs from markdown', () => {
    render(
      wrap(
        <WorkbookView
          markdown={'## Aktualny stan\n\nbaseline 12 podciągnięć\n\n## Lekcje\n\n- chwyt szerszy = łatwiej'}
          updatedAt={new Date('2026-05-21T10:00:00Z')}
        />,
      ),
    );
    expect(screen.getByText('Aktualny stan')).toBeInTheDocument();
    expect(screen.getByText('Lekcje')).toBeInTheDocument();
    expect(screen.getByText(/baseline 12 podciągnięć/)).toBeInTheDocument();
  });

  it('shows the update time in Europe/Warsaw, not UTC', () => {
    render(
      wrap(<WorkbookView markdown="# x" updatedAt={new Date('2026-06-10T10:12:00Z')} />),
    );
    expect(screen.getByText(/2026-06-10 12:12/)).toBeInTheDocument();
    expect(screen.queryByText(/10:12/)).not.toBeInTheDocument();
  });
});
