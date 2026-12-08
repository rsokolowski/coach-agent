import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { VideoFallbackList } from '@/ui/video/VideoFallbackList';
import type { InlineVideoRef } from '@/server/agent/types';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider
    locale="pl"
    messages={{ Video: { openOnYouTube: 'Otwórz na YouTube', fallbackHeading: 'Wideo techniki' } }}
  >
    {ui}
  </NextIntlClientProvider>
);

const ref = (over: Partial<InlineVideoRef> = {}): InlineVideoRef => ({
  slug: 'a', namePl: 'A', videoId: 'aaaaaaaaaaa', startSec: 0, title: '', author: '', ...over,
});

describe('VideoFallbackList', () => {
  it('renders a heading and one collapsed toggle per video', () => {
    render(wrap(<VideoFallbackList videos={[ref({ slug: 'a', namePl: 'A' }), ref({ slug: 'b', namePl: 'B' })]} />));
    expect(screen.getByText('Wideo techniki')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'A' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'B' })).toBeInTheDocument();
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('renders nothing for an empty list', () => {
    const { container } = render(wrap(<VideoFallbackList videos={[]} />));
    expect(container).toBeEmptyDOMElement();
  });
});
