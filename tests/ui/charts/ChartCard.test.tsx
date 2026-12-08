import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { ChartCard } from '@/ui/charts/ChartCard';

function withIntl(node: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="pl" messages={messages}>
      {node}
    </NextIntlClientProvider>
  );
}

describe('ChartCard', () => {
  it('fetches points and renders the chart name', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            chartId: 'c1',
            name: 'Top set – podciąganie',
            spec: { type: 'line', title: 'Top set' },
            points: [
              { t: '2026-05-15', val: 10 },
              { t: '2026-05-22', val: 12 },
            ],
          }),
          { status: 200 },
        ),
      ),
    );

    render(withIntl(<ChartCard id="c1" name="Top set – podciąganie" />));

    expect(screen.getByText('Top set – podciąganie')).toBeInTheDocument();
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/charts/c1/data'));
    expect(screen.getByRole('link', { name: 'Zapytaj AI' })).toHaveAttribute(
      'href',
      expect.stringMatching(/^\/chat\?prefill=/),
    );

    vi.unstubAllGlobals();
  });

  it('renders a no-data message when points is empty', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({ chartId: 'c2', name: 'Empty', spec: { type: 'line', title: 'Empty' }, points: [] }),
          { status: 200 },
        ),
      ),
    );
    render(withIntl(<ChartCard id="c2" name="Empty" />));
    await waitFor(() => expect(screen.getByText(/Brak danych/)).toBeInTheDocument());
    vi.unstubAllGlobals();
  });
});
