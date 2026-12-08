import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { InlineFrameToggle } from '@/ui/clips/InlineFrameToggle';
import { FrameFallbackList } from '@/ui/clips/FrameFallbackList';
import { Message } from '@/ui/chat/Message';
import type { InlineFrameRef } from '@/server/agent/types';

function wrap(ui: React.ReactNode) {
  return render(
    <NextIntlClientProvider locale="pl" messages={messages}>
      {ui}
    </NextIntlClientProvider>,
  );
}

describe('InlineFrameToggle', () => {
  it('collapsed: no <img> in the DOM; click expands to /api/photos/{id}; click collapses', () => {
    wrap(<InlineFrameToggle id="p1" label="dobra pozycja" caption="Stabilny tripod." />);
    expect(document.querySelector('img')).toBeNull();
    fireEvent.click(screen.getByRole('button'));
    const img = document.querySelector('img')!;
    expect(img.getAttribute('src')).toBe('/api/photos/p1');
    expect(screen.getByText('Stabilny tripod.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button'));
    expect(document.querySelector('img')).toBeNull();
  });

  it('shows the markdown label collapsed, not the caption', () => {
    wrap(<InlineFrameToggle id="p1" label="dobra pozycja" caption="Stabilny tripod." />);
    expect(screen.getByRole('button', { name: /dobra pozycja/ })).toBeInTheDocument();
    expect(screen.queryByText('Stabilny tripod.')).not.toBeInTheDocument();
  });

  it('renders no caption block when caption is empty', () => {
    wrap(<InlineFrameToggle id="p1" label="klatka" />);
    fireEvent.click(screen.getByRole('button'));
    expect(document.querySelector('img')).not.toBeNull();
    // panel holds only the img, no caption span
    expect(screen.queryByText(/Stabilny/)).not.toBeInTheDocument();
  });
});

const fref = (over: Partial<InlineFrameRef> = {}): InlineFrameRef => ({
  id: 'f1',
  caption: 'Łokcie szeroko.',
  ...over,
});

describe('FrameFallbackList', () => {
  it('renders nothing when empty', () => {
    const { container } = wrap(<FrameFallbackList frames={[]} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders a heading and a collapsed toggle per unlinked frame', () => {
    wrap(<FrameFallbackList frames={[fref(), fref({ id: 'f2', caption: 'Plecy proste.' })]} />);
    expect(screen.getByText(messages.Clip.framesHeading)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Łokcie szeroko\./ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Plecy proste\./ })).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull(); // all collapsed
  });
});

describe('Message #frame: branch', () => {
  it('renders a #frame: link as a collapsed toggle resolved from frames[]', () => {
    wrap(
      <Message
        role="assistant"
        text={'Zobacz [dobra pozycja](#frame:f1) na nagraniu.'}
        frames={[fref({ id: 'f1', caption: 'Stabilny tripod.' })]}
      />,
    );
    const toggle = screen.getByRole('button', { name: /dobra pozycja/ });
    expect(toggle).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull(); // collapsed
    fireEvent.click(toggle);
    expect(document.querySelector('img')!.getAttribute('src')).toBe('/api/photos/f1');
    expect(screen.getByText('Stabilny tripod.')).toBeInTheDocument();
  });

  it('renders an unmatched #frame: id as plain text (the label), no toggle', () => {
    wrap(<Message role="assistant" text={'Zobacz [dobra pozycja](#frame:nope) tutaj.'} frames={[]} />);
    expect(screen.queryByRole('button', { name: /dobra pozycja/ })).not.toBeInTheDocument();
    expect(screen.getByText(/dobra pozycja/)).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull();
  });

  it('lists a frame not linked inline in the fallback group', () => {
    wrap(
      <Message
        role="assistant"
        text={'Świetny ruch.'}
        frames={[fref({ id: 'f9', caption: 'Kolana stabilne.' })]}
      />,
    );
    expect(screen.getByText(messages.Clip.framesHeading)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Kolana stabilne\./ })).toBeInTheDocument();
  });

  it('does not list an inline-linked frame in the fallback group', () => {
    wrap(
      <Message
        role="assistant"
        text={'[dobra pozycja](#frame:f1)'}
        frames={[fref({ id: 'f1', caption: 'Stabilny tripod.' })]}
      />,
    );
    expect(screen.queryByText(messages.Clip.framesHeading)).not.toBeInTheDocument();
  });
});

describe('Message user clip bubble', () => {
  it('renders a <video> pointing at /api/clips/{id} for a user clip', () => {
    wrap(<Message role="user" text="moja technika" clip={{ id: 'c1', mime: 'video/mp4' }} />);
    const video = document.querySelector('video')!;
    expect(video).not.toBeNull();
    expect(video.getAttribute('src')).toBe('/api/clips/c1');
    expect(video.hasAttribute('controls')).toBe(true);
  });

  it('does not render a clip <video> on assistant messages', () => {
    wrap(<Message role="assistant" text="ok" />);
    expect(document.querySelector('video')).toBeNull();
  });
});
