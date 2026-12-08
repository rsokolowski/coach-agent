import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { AboutMeModal } from '@/ui/account/AboutMeModal';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

const t = messages.AboutMe;

function stubFetch(body: unknown, ok = true) {
  const fetchMock = vi.fn(async () => ({ ok, json: async () => body }));
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe('AboutMeModal', () => {
  it('renders no dialog and does not fetch while closed', () => {
    const fetchMock = stubFetch({});
    render(wrap(<AboutMeModal open={false} onClose={() => {}} />));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches on open and renders notes markdown plus the basics row', async () => {
    stubFetch({
      notes: '## Sprzęt\n\n- drążek w drzwiach',
      basics: { age: 34, sex: 'male', weight_kg: 78, height_cm: 182 },
      updatedAt: '2026-06-10T10:12:00Z',
    });
    render(wrap(<AboutMeModal open onClose={() => {}} />));

    expect(await screen.findByText('Sprzęt')).toBeInTheDocument();
    expect(screen.getByText(/drążek w drzwiach/)).toBeInTheDocument();
    // basics: labels + values, sex mapped to Polish, units appended
    expect(screen.getByText(t.age)).toBeInTheDocument();
    expect(screen.getByText('34')).toBeInTheDocument();
    expect(screen.getByText(t.male)).toBeInTheDocument();
    expect(screen.getByText('78 kg')).toBeInTheDocument();
    expect(screen.getByText('182 cm')).toBeInTheDocument();
    expect(global.fetch).toHaveBeenCalledWith('/api/profile/about', expect.objectContaining({}));
  });

  it('shows the empty state when there are no notes and no basics', async () => {
    stubFetch({ notes: '', basics: {}, updatedAt: null });
    render(wrap(<AboutMeModal open onClose={() => {}} />));
    expect(await screen.findByText(t.empty)).toBeInTheDocument();
  });

  it('shows an error when the fetch fails', async () => {
    stubFetch({}, false);
    render(wrap(<AboutMeModal open onClose={() => {}} />));
    expect(await screen.findByText(t.error)).toBeInTheDocument();
  });

  it('calls onClose when the close button is pressed', async () => {
    stubFetch({ notes: 'cokolwiek', basics: {}, updatedAt: null });
    const onClose = vi.fn();
    render(wrap(<AboutMeModal open onClose={onClose} />));
    await screen.findByText('cokolwiek');
    fireEvent.click(screen.getByRole('button', { name: 'Zamknij' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('refetches each time it is reopened (reflects mid-session note edits)', async () => {
    const fetchMock = stubFetch({ notes: 'wersja 1', basics: {}, updatedAt: null });
    const { rerender } = render(wrap(<AboutMeModal open onClose={() => {}} />));
    await screen.findByText('wersja 1');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    rerender(wrap(<AboutMeModal open={false} onClose={() => {}} />));
    rerender(wrap(<AboutMeModal open onClose={() => {}} />));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });
});
