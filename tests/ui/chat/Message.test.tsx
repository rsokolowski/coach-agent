import { describe, it, expect, vi } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { fireEvent } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { Message } from '@/ui/chat/Message';
import type { InlineVideoRef } from '@/server/agent/types';

const vref = (over: Partial<InlineVideoRef> = {}): InlineVideoRef => ({
  slug: 'squat', namePl: 'przysiad', videoId: 'dQw4w9WgXcQ', startSec: 42, title: 'T', author: 'A', ...over,
});

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

describe('Message markdown rendering', () => {
  it('renders assistant bold and emphasis as elements, not literal asterisks', () => {
    render(wrap(<Message role="assistant" text={'To **ważne** oraz *istotne*.'} />));
    const strong = screen.getByText('ważne');
    expect(strong.tagName).toBe('STRONG');
    const em = screen.getByText('istotne');
    expect(em.tagName).toBe('EM');
    expect(screen.queryByText(/\*\*/)).not.toBeInTheDocument();
  });

  it('renders assistant numbered lists as list items', () => {
    render(wrap(<Message role="assistant" text={'1. Drążek\n2. Kółka'} />));
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('Drążek');
  });

  it('renders soft line breaks as <br> and no stray inter-block blank lines', () => {
    const { container } = render(
      wrap(<Message role="assistant" text={'Linia pierwsza\nLinia druga'} />),
    );
    expect(container.querySelector('br')).not.toBeNull();
    // the markdown container must not use pre-wrap (it would render newlines
    // between block elements as blank lines — the mobile formatting bug)
    expect(container.querySelector('.chat-markdown')?.className).not.toContain(
      'whitespace-pre-wrap',
    );
  });

  it('scrubs bracketed internal UUIDs leaked into assistant text', () => {
    render(
      wrap(
        <Message
          role="assistant"
          text={'Masz 3 serie [b3e8bc8e-9dd2-4a75-be6b-e5453b654033] do zrobienia.'}
        />,
      ),
    );
    expect(screen.getByText('Masz 3 serie do zrobienia.')).toBeInTheDocument();
    expect(screen.queryByText(/b3e8bc8e/)).not.toBeInTheDocument();
  });

  it('keeps user text literal (no markdown interpretation)', () => {
    render(wrap(<Message role="user" text={'mam **13** podciągnięć'} />));
    expect(screen.getByText('mam **13** podciągnięć')).toBeInTheDocument();
  });
});

describe('Message form-answer card', () => {
  const answers = [
    { key: 'age', label: 'Ile masz lat?', value: 39 },
    { key: 'sex', label: 'Płeć', value: 'male', note: 'bez zmian' },
  ];

  it('renders labels and values instead of the raw serialization', () => {
    render(
      wrap(
        <Message role="user" text={'Form answers:\n- age: 39\n- sex: "male"'} formAnswers={answers} />,
      ),
    );
    expect(screen.getByText('Twoje odpowiedzi')).toBeInTheDocument();
    expect(screen.getByText('Ile masz lat?')).toBeInTheDocument();
    expect(screen.getByText('39')).toBeInTheDocument();
    expect(screen.getByText(/bez zmian/)).toBeInTheDocument();
    expect(screen.queryByText(/Form answers/)).not.toBeInTheDocument();
  });

  it('renders the raw text when no formAnswers metadata is present (old rows)', () => {
    render(wrap(<Message role="user" text={'Form answers:\n- age: 39'} />));
    expect(screen.getByText(/Form answers/)).toBeInTheDocument();
  });
});

describe('Message exercise-context pill', () => {
  it('renders the exercise-context pill on user messages', () => {
    render(wrap(<Message role="user" text="jak to zrobić?" exerciseName="podciąganie" />));
    expect(
      screen.getByText(new RegExp(`${messages.Chat.exerciseContextLabel}.*podciąganie`)),
    ).toBeInTheDocument();
  });
});

describe('Message working card', () => {
  it('shows the working card while streaming with no text yet', () => {
    render(
      wrap(
        <Message
          role="assistant"
          text=""
          streaming
          toolChips={[{ name: 'get_plan_item' }]}
        />,
      ),
    );
    expect(screen.getByText(messages.Chat.trainerWorking)).toBeInTheDocument();
  });

  it('spins only the newest chip while streaming (earlier chips are a quiet done-trace)', () => {
    render(
      wrap(
        <Message
          role="assistant"
          text=""
          streaming
          toolChips={[{ name: 'set_plan_day', settled: true }, { name: 'query_plan_items' }]}
        />,
      ),
    );
    const gears = screen.getAllByText('⚙');
    expect(gears).toHaveLength(2);
    // First chip settled -> static; last chip not settled -> spinning.
    expect(gears[0]!.className).not.toContain('animate-spin');
    expect(gears[1]!.className).toContain('animate-spin');
  });

  it('never spins a chip on a settled (non-streaming) bubble', () => {
    render(
      wrap(
        <Message role="assistant" text="Gotowe" toolChips={[{ name: 'set_plan_day' }]} />,
      ),
    );
    expect(screen.getByText('⚙').className).not.toContain('animate-spin');
  });
});

describe('Message working card — activity phases, alive dots, escalating hints', () => {
  // Simulates ChatPanel: the pre-activity working label is the "reading" copy.
  const workingBase = {
    role: 'assistant' as const,
    text: '',
    streaming: true,
    workingLabel: messages.Chat.workingReading,
  };
  const withProps = (over: Record<string, unknown>) =>
    wrap(<Message {...workingBase} {...over} />);

  it('shows the reading label before any activity, then phase labels', () => {
    const { rerender } = render(withProps({}));
    expect(screen.getByText(messages.Chat.workingReading)).toBeInTheDocument();
    rerender(withProps({ activity: { phase: 'thinking', at: new Date().toISOString() } }));
    expect(screen.getByText(messages.Chat.workingThinking)).toBeInTheDocument();
    rerender(withProps({ activity: { phase: 'writing', at: new Date().toISOString() } }));
    expect(screen.getByText(messages.Chat.workingChat)).toBeInTheDocument();
  });

  it('marks the dots alive while the pulse is fresh and calm when stale', () => {
    vi.useFakeTimers();
    try {
      const { container } = render(
        withProps({ activity: { phase: 'writing', at: new Date().toISOString() } }),
      );
      expect(container.querySelector('.trainer-dot-active')).not.toBeNull();
      act(() => {
        vi.advanceTimersByTime(7000);
      });
      expect(container.querySelector('.trainer-dot-active')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('escalates the wait hint at 20s and 60s', () => {
    vi.useFakeTimers();
    try {
      render(withProps({ createdAt: new Date().toISOString() }));
      expect(screen.queryByText(messages.Chat.workingSlowHint1)).toBeNull();
      act(() => {
        vi.advanceTimersByTime(21000);
      });
      expect(screen.getByText(messages.Chat.workingSlowHint1)).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(40000); // total 61s
      });
      expect(screen.getByText(messages.Chat.workingSlowHint2)).toBeInTheDocument();
      expect(screen.queryByText(messages.Chat.workingSlowHint1)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Message inline videos', () => {
  it('renders a #video: link as a collapsed toggle resolved from videos[]', () => {
    render(wrap(<Message role="assistant" text={'Zrób [przysiad](#video:squat) — 8 powt.'} videos={[vref()]} />));
    const toggle = screen.getByRole('button', { name: 'przysiad' });
    expect(toggle).toBeInTheDocument();
    expect(document.querySelector('iframe')).toBeNull(); // collapsed
    fireEvent.click(toggle);
    const iframe = document.querySelector('iframe')!;
    expect(iframe.getAttribute('src')).toContain('embed/dQw4w9WgXcQ');
    expect(iframe.getAttribute('src')).toContain('start=42');
  });

  it('renders an unmatched #video: slug as plain text, no toggle', () => {
    render(wrap(<Message role="assistant" text={'Zrób [przysiad](#video:unknown) teraz.'} videos={[]} />));
    expect(screen.queryByRole('button', { name: 'przysiad' })).not.toBeInTheDocument();
    expect(screen.getByText(/przysiad/)).toBeInTheDocument();
  });

  it('lists a fetched video not linked inline in the fallback group', () => {
    render(wrap(<Message role="assistant" text={'Plan na dziś.'} videos={[vref({ slug: 'dead-bug', namePl: 'dead bug' })]} />));
    expect(screen.getByText(messages.Video.fallbackHeading)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'dead bug' })).toBeInTheDocument();
  });

  it('does not list an inline-linked video in the fallback group', () => {
    render(wrap(<Message role="assistant" text={'[przysiad](#video:squat)'} videos={[vref()]} />));
    expect(screen.queryByText(messages.Video.fallbackHeading)).not.toBeInTheDocument();
  });

  it('keeps a video in the fallback list when its slug appears only as bare #video: prose (not a link)', () => {
    render(wrap(<Message role="assistant" text={'Zrób przysiad (zob. #video:squat).'} videos={[vref()]} />));
    // Bare prose is NOT a markdown link → no inline toggle is produced; the video must NOT be hidden.
    expect(screen.getByText(messages.Video.fallbackHeading)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'przysiad' })).toBeInTheDocument();
  });

  it('does not double-show a video referenced via a reference-style markdown link', () => {
    render(wrap(<Message role="assistant" text={'Zrób [przysiad][p] dzisiaj.\n\n[p]: #video:squat'} videos={[vref()]} />));
    // The reference link resolves to a single inline toggle (renderAnchor matches the href)...
    expect(screen.getAllByRole('button', { name: 'przysiad' })).toHaveLength(1);
    // ...and the same video must NOT also appear in the fallback group (no double-show).
    expect(screen.queryByText(messages.Video.fallbackHeading)).not.toBeInTheDocument();
  });

  // (D1a) The trainer occasionally fabricates a bare YouTube URL (no video id) into prose,
  // violating the "never write a real URL" rule. A non-#video: href must render as plain
  // text — never a live (dead-end) anchor.
  it('renders a bare youtube URL as plain text, not a clickable anchor', () => {
    const { container } = render(
      wrap(<Message role="assistant" text={'Zobacz [Landmine press](https://www.youtube.com) tutaj.'} />),
    );
    expect(screen.getByText(/Landmine press/)).toBeInTheDocument();
    expect(container.querySelector('a')).toBeNull();
    expect(container.querySelector('a[href="https://www.youtube.com"]')).toBeNull();
  });

  // (D1b) Adjacent `[A](#video:a)[B](#video:b)` links: CommonMark parses the first and
  // spills the second's `](#video:b)` as literal text. After normalisation both must
  // resolve to toggles with no literal `](#video:` leaking.
  it('resolves two adjacent #video: links as toggles with no literal markup leaking', () => {
    render(
      wrap(
        <Message
          role="assistant"
          text={'[Podciąganie](#video:pull-up)[Martwy zwis](#video:dead-hang)'}
          videos={[
            vref({ slug: 'pull-up', namePl: 'podciąganie' }),
            vref({ slug: 'dead-hang', namePl: 'martwy zwis' }),
          ]}
        />,
      ),
    );
    expect(screen.getByRole('button', { name: 'Podciąganie' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Martwy zwis' })).toBeInTheDocument();
    expect(screen.queryByText(/\]\(#video:/)).not.toBeInTheDocument();
  });

  // (D1b) A malformed video link (its inline parse fails) must still surface via the
  // fallback list instead of vanishing — the pre-scan must not count it as inlined.
  it('keeps a malformed inline #video: link in the fallback list', () => {
    render(
      wrap(
        <Message
          role="assistant"
          // The label contains nested brackets, so the inline link is not well-formed.
          text={'Zrób [Przysiad [głęboki]](#video:squat) teraz.'}
          videos={[vref()]}
        />,
      ),
    );
    expect(screen.getByText(messages.Video.fallbackHeading)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'przysiad' })).toBeInTheDocument();
  });
});
