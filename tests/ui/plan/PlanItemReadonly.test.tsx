import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { PlanItemReadonly } from '@/ui/plan/PlanItemReadonly';
import type { PlannedPayload } from '@/server/agent/shapes';

function withIntl(node: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="pl" messages={messages}>
      {node}
    </NextIntlClientProvider>
  );
}

function item(target: Record<string, unknown>) {
  const planned: PlannedPayload = {
    title: 'Trening',
    blocks: [{ name: 'Główna', exercises: [{ exercise_name: 'Ćwiczenie', target, notes: '' }] }],
    estimated_duration_min: 30,
  } as unknown as PlannedPayload;
  return { id: 'x', type: 'work', status: 'planned', planned };
}

describe('PlanItemReadonly target description', () => {
  it('humanizes long durations into minutes', () => {
    render(withIntl(<PlanItemReadonly item={item({ sets: 1, duration_sec: 1500 })} />));
    expect(screen.getByText(/25 min/)).toBeInTheDocument();
    expect(screen.queryByText(/1500/)).not.toBeInTheDocument();
  });

  it('keeps short holds in seconds', () => {
    render(withIntl(<PlanItemReadonly item={item({ sets: 3, duration_sec: 20 })} />));
    expect(screen.getByText(/20 s/)).toBeInTheDocument();
  });

  it('humanizes long distances into kilometers', () => {
    render(withIntl(<PlanItemReadonly item={item({ distance_m: 120000 })} />));
    expect(screen.getByText(/120 km/)).toBeInTheDocument();
    expect(screen.queryByText(/120000/)).not.toBeInTheDocument();
  });

  it('uses Polish "powt." instead of English "reps"', () => {
    render(withIntl(<PlanItemReadonly item={item({ sets: 3, reps: 5 })} />));
    expect(screen.getByText(/5 powt\./)).toBeInTheDocument();
    expect(screen.queryByText(/reps/)).not.toBeInTheDocument();
  });

  // shapes.ts normalizes AMRAP to the string "max"; describeTarget must render it as a
  // visible max-effort label rather than silently dropping it (blank reps).
  it('renders the AMRAP "max" sentinel for reps as a max-effort label', () => {
    render(withIntl(<PlanItemReadonly item={item({ sets: 3, reps: 'max' })} />));
    expect(screen.getByText(/maks\. powt\./)).toBeInTheDocument();
  });

  it('renders the AMRAP "max" sentinel for rpe', () => {
    render(withIntl(<PlanItemReadonly item={item({ sets: 3, rpe: 'max' })} />));
    expect(screen.getByText(/RPE maks\./)).toBeInTheDocument();
  });
});

describe('PlanItemReadonly session details', () => {
  it('shows the planned technique notes under the exercise', () => {
    render(
      withIntl(
        <PlanItemReadonly
          item={item({ sets: 3, reps: 8, notes: 'Tempo 1-0-3-0. Rotuj kółka do podchwytu.' })}
        />,
      ),
    );
    expect(screen.getByText(/Tempo 1-0-3-0/)).toBeInTheDocument();
  });

  it('appends the rest interval to the target description', () => {
    render(withIntl(<PlanItemReadonly item={item({ sets: 3, reps: 8, rest_sec: 180 })} />));
    expect(screen.getByText(/przerwa 3 min/)).toBeInTheDocument();
  });

  it('shows the estimated session duration', () => {
    render(withIntl(<PlanItemReadonly item={item({ sets: 3, reps: 8 })} />));
    expect(screen.getByText(/~30 min/)).toBeInTheDocument();
  });

  it('renders warmup and cooldown guidance', () => {
    const planned = {
      title: 'Trening C',
      blocks: [{ name: 'Główna', exercises: [{ exercise_name: 'Ćwiczenie', target: { sets: 3, reps: 8 } }] }],
      estimated_duration_min: 45,
      warmup: { duration_min: 10, notes: 'Nadgarstki, krążenia ramion.' },
      cooldown: { notes: 'Wiszenie bierne na drążku.' },
    } as unknown as PlannedPayload;
    render(withIntl(<PlanItemReadonly item={{ id: 'x', type: 'work', status: 'planned', planned }} />));
    expect(screen.getByText(/Rozgrzewka · ~10 min/)).toBeInTheDocument();
    expect(screen.getByText(/krążenia ramion/)).toBeInTheDocument();
    expect(screen.getByText('Wyciszenie')).toBeInTheDocument();
    expect(screen.getByText(/Wiszenie bierne/)).toBeInTheDocument();
  });
});

describe('PlanItemReadonly technique video', () => {
  const video = {
    id: 'ex-id',
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    videoId: 'dQw4w9WgXcQ',
    demoStartSec: 42,
  };

  it('makes the exercise name a collapsed toggle that expands the player in place', () => {
    render(withIntl(<PlanItemReadonly item={item({ sets: 3, reps: 8 })} videos={{ Ćwiczenie: video }} />));
    const toggle = screen.getByRole('button', { name: 'Ćwiczenie' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(document.querySelector('iframe')).toBeNull();
    fireEvent.click(toggle);
    expect(document.querySelector('iframe')?.getAttribute('src')).toBe(
      'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=42',
    );
    expect(screen.getByRole('link', { name: 'Otwórz na YouTube' })).toHaveAttribute(
      'href',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s',
    );
  });

  it('pre-expands the named exercise via videoDefaultOpenFor (landing affordance)', () => {
    render(
      withIntl(
        <PlanItemReadonly
          item={item({ sets: 3, reps: 8 })}
          videos={{ Ćwiczenie: video }}
          videoDefaultOpenFor="Ćwiczenie"
        />,
      ),
    );
    expect(screen.getByRole('button', { name: 'Ćwiczenie' })).toHaveAttribute('aria-expanded', 'true');
    expect(document.querySelector('iframe')).not.toBeNull();
  });

  it('shows no separate "wideo: technika" link', () => {
    render(withIntl(<PlanItemReadonly item={item({ sets: 3, reps: 8 })} videos={{ Ćwiczenie: video }} />));
    expect(screen.queryByText(/wideo: technika/)).not.toBeInTheDocument();
  });

  it('renders the exercise name as plain text when there is no resolved video', () => {
    render(withIntl(<PlanItemReadonly item={item({ sets: 3, reps: 8 })} videos={{}} />));
    expect(screen.queryByRole('button', { name: 'Ćwiczenie' })).not.toBeInTheDocument();
    expect(screen.getByText('Ćwiczenie')).toBeInTheDocument();
  });
});

describe('PlanItemReadonly actual outcomes', () => {
  it('renders the actual section for done items', () => {
    render(
      withIntl(
        <PlanItemReadonly
          item={{
            ...item({ sets: 3, reps: 8 }),
            status: 'done',
            actual: {
              blocks: [
                { name: 'Main', exercises: [{ exercise_name: 'podciąganie', sets: [{ reps: 8 }, { reps: 6 }] }] },
              ],
            },
          }}
        />,
      ),
    );
    expect(screen.getByText('Wykonane')).toBeInTheDocument();
    expect(screen.getByText(/#2 6 powt\./)).toBeInTheDocument();
  });

  it('renders the skipped note for skipped items without actual', () => {
    render(withIntl(<PlanItemReadonly item={{ ...item({ sets: 3, reps: 8 }), status: 'skipped', actual: null }} />));
    expect(screen.getByText('Pominięte — nie trenowano')).toBeInTheDocument();
    expect(screen.queryByText('Wykonane')).not.toBeInTheDocument();
  });
});
