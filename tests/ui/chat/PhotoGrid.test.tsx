import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { PhotoGrid } from '@/ui/chat/PhotoGrid';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

const P1 = { id: '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b' };
const P2 = { id: '1d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b' };

// The lightbox img is the one with the object-contain class.
const lightboxImg = () =>
  screen
    .getAllByRole('img')
    .find((el) => el.className.includes('object-contain')) as HTMLImageElement;

describe('PhotoGrid', () => {
  it('renders thumbnails from the photos API', () => {
    render(wrap(<PhotoGrid photos={[P1, P2]} />));
    const imgs = screen.getAllByAltText(/^Zdjęcie przesłane przez użytkownika/);
    expect(imgs).toHaveLength(2);
    expect(imgs[0]).toHaveAttribute('src', `/api/photos/${P1.id}`);
    expect(imgs[0]).toHaveAttribute('alt', 'Zdjęcie przesłane przez użytkownika (1/2)');
    expect(imgs[1]).toHaveAttribute('alt', 'Zdjęcie przesłane przez użytkownika (2/2)');
  });

  it('opens and closes the lightbox', async () => {
    render(wrap(<PhotoGrid photos={[P1]} />));
    await userEvent.click(screen.getByRole('button', { name: 'Zdjęcie przesłane przez użytkownika' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Zamknij' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('navigates between photos in the lightbox', async () => {
    render(wrap(<PhotoGrid photos={[P1, P2]} />));
    await userEvent.click(screen.getAllByRole('button', { name: /^Zdjęcie przesłane przez użytkownika/ })[0]!);
    expect(screen.getByText('1 / 2')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Następne zdjęcie' }));
    expect(screen.getByText('2 / 2')).toBeInTheDocument();
    expect(lightboxImg()).toHaveAttribute('src', `/api/photos/${P2.id}`);
  });

  it('advances with the ArrowRight key in the lightbox', async () => {
    render(wrap(<PhotoGrid photos={[P1, P2]} />));
    await userEvent.click(screen.getAllByRole('button', { name: /^Zdjęcie przesłane przez użytkownika/ })[0]!);
    expect(screen.getByText('1 / 2')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(screen.getByText('2 / 2')).toBeInTheDocument();
  });

  it('wraps around from the first photo to the last with prev', async () => {
    render(wrap(<PhotoGrid photos={[P1, P2]} />));
    await userEvent.click(screen.getAllByRole('button', { name: /^Zdjęcie przesłane przez użytkownika/ })[0]!);
    expect(screen.getByText('1 / 2')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Poprzednie zdjęcie' }));
    expect(screen.getByText('2 / 2')).toBeInTheDocument();
    expect(lightboxImg()).toHaveAttribute('src', `/api/photos/${P2.id}`);
  });

  it('lightbox img src matches the opened photo', async () => {
    render(wrap(<PhotoGrid photos={[P1, P2]} />));
    await userEvent.click(screen.getAllByRole('button', { name: /^Zdjęcie przesłane przez użytkownika/ })[1]!);
    expect(screen.getByText('2 / 2')).toBeInTheDocument();
    expect(lightboxImg()).toHaveAttribute('src', `/api/photos/${P2.id}`);
  });

  it('shows no prev/next buttons for a single photo', async () => {
    render(wrap(<PhotoGrid photos={[P1]} />));
    await userEvent.click(screen.getByRole('button', { name: 'Zdjęcie przesłane przez użytkownika' }));
    expect(screen.queryByRole('button', { name: 'Poprzednie zdjęcie' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Następne zdjęcie' })).not.toBeInTheDocument();
  });

  it('shows a placeholder tile when the image fails to load', () => {
    render(wrap(<PhotoGrid photos={[P1]} />));
    fireEvent.error(screen.getByAltText('Zdjęcie przesłane przez użytkownika'));
    expect(screen.getByText('Zdjęcie niedostępne')).toBeInTheDocument();
  });

  it('shows the unavailable placeholder in the lightbox when the full image 404s', async () => {
    render(wrap(<PhotoGrid photos={[P1]} />));
    await userEvent.click(screen.getByRole('button', { name: 'Zdjęcie przesłane przez użytkownika' }));
    fireEvent.error(lightboxImg());
    // Both the lightbox body and the thumbnail flip to the placeholder.
    expect(screen.getAllByText('Zdjęcie niedostępne').length).toBeGreaterThan(0);
  });
});
