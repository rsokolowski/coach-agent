import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { ExerciseVideoToggle } from '@/ui/video/ExerciseVideoToggle';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider
    locale="pl"
    messages={{ Video: { openOnYouTube: 'Otwórz na YouTube', fallbackHeading: 'Wideo techniki' } }}
  >
    {ui}
  </NextIntlClientProvider>
);

describe('ExerciseVideoToggle', () => {
  it('is collapsed by default — no iframe mounted', () => {
    render(wrap(<ExerciseVideoToggle videoId="abc12345678" startSec={42} label="Przysiad" />));
    expect(screen.getByRole('button', { name: 'Przysiad' })).toHaveAttribute('aria-expanded', 'false');
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('expands in place on click — a cued nocookie iframe, no autoplay', () => {
    render(wrap(<ExerciseVideoToggle videoId="abc12345678" startSec={42} label="Przysiad" />));
    fireEvent.click(screen.getByRole('button', { name: 'Przysiad' }));
    const iframe = document.querySelector('iframe')!;
    expect(iframe.getAttribute('src')).toBe('https://www.youtube-nocookie.com/embed/abc12345678?start=42');
    expect(iframe.getAttribute('allow') ?? '').not.toContain('autoplay');
  });

  it('renders the YouTube deep-link cued to the demo second when expanded', () => {
    render(wrap(<ExerciseVideoToggle videoId="abc12345678" startSec={42} label="Przysiad" />));
    fireEvent.click(screen.getByRole('button', { name: 'Przysiad' }));
    const link = screen.getByRole('link', { name: 'Otwórz na YouTube' });
    expect(link).toHaveAttribute('href', 'https://www.youtube.com/watch?v=abc12345678&t=42s');
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('collapses again on a second click', () => {
    render(wrap(<ExerciseVideoToggle videoId="abc12345678" startSec={42} label="Przysiad" />));
    const btn = screen.getByRole('button', { name: 'Przysiad' });
    fireEvent.click(btn);
    expect(document.querySelector('iframe')).not.toBeNull();
    fireEvent.click(btn);
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('mounts expanded with defaultOpen and still collapses on click', () => {
    render(wrap(<ExerciseVideoToggle videoId="abc12345678" startSec={0} label="Przysiad" defaultOpen />));
    const btn = screen.getByRole('button', { name: 'Przysiad' });
    expect(btn).toHaveAttribute('aria-expanded', 'true');
    expect(document.querySelector('iframe')).not.toBeNull();
    fireEvent.click(btn);
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('renders the meta slot (e.g. target description) next to the label', () => {
    render(wrap(<ExerciseVideoToggle videoId="abc12345678" startSec={0} label="Przysiad" meta="3 × 8 powt." />));
    expect(screen.getByText('3 × 8 powt.')).toBeInTheDocument();
  });

  it('links the toggle button to the expanded panel via aria-controls', () => {
    render(wrap(<ExerciseVideoToggle videoId="abc12345678" startSec={0} label="Przysiad" />));
    const btn = screen.getByRole('button', { name: 'Przysiad' });
    const panelId = btn.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    fireEvent.click(btn);
    const panel = document.getElementById(panelId!);
    expect(panel).not.toBeNull();
    expect(panel!.querySelector('iframe')).not.toBeNull();
  });

  it('uses the explicit name prop for the iframe title when the label is not a string', () => {
    render(
      wrap(
        <ExerciseVideoToggle
          videoId="abc12345678"
          startSec={0}
          label={<span>Przysiad — 8 powt.</span>}
          name="przysiad"
        />,
      ),
    );
    fireEvent.click(screen.getByRole('button'));
    // The accessible name comes from the explicit `name`, not the generic 'video' fallback.
    expect(screen.getByTitle('przysiad')).not.toBeNull();
    expect(screen.queryByTitle('video')).toBeNull();
  });
});
