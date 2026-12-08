import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { SessionLogger } from '@/ui/today/SessionLogger';
import type { PlannedPayload } from '@/server/agent/shapes';

// Nearest ancestor (inclusive) that FocusUnit marks as a scroll-snap unit.
const snapUnitOf = (el: HTMLElement | null): HTMLElement | null => {
  let cur: HTMLElement | null = el;
  while (cur) {
    if (cur.style?.scrollSnapAlign === 'center') return cur;
    cur = cur.parentElement;
  }
  return null;
};

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider
    locale="pl"
    messages={{
      Today: {
        title: 'Dziś',
        empty: 'pusto',
        coachNote: 'Notatka',
        addSet: '+ set',
        save: 'Zapisz',
        saving: 'Zapisuję',
        saved: 'OK',
        saveError: 'Błąd',
        mood: 'Mood',
        moodGreat: 'Great',
        moodOk: 'OK',
        moodBad: 'Bad',
        duration: 'Czas',
        userNotes: 'Notatka',
        exercise: 'Ćwiczenie',
        block: 'Blok',
        removeSet: 'Usuń set',
        colReps: 'powt.',
        colWeight: 'kg',
        colRpe: 'RPE',
        rpeInfoLabel: 'Co to jest RPE?',
        rpeInfoText: 'RPE to skala 1-10 subiektywnego wysiłku.',
        colDuration: 'czas (s)',
        colDistance: 'dystans (m)',
        addWeightCol: '+ kg',
        addRpeCol: '+ RPE',
        askCoach: 'Zapytaj trenera',
        videoLink: 'wideo: technika',
        addNote: '+ notatka',
        exerciseNotes: 'Notatka do ćwiczenia (opcjonalna)',
        warmupTitle: 'Rozgrzewka',
        cooldownTitle: 'Wyciszenie',
        restLabel: 'przerwa',
        restTimerStart: 'Uruchom minutnik przerwy',
        restTimerCancel: 'Zatrzymaj minutnik',
        restTimerDone: 'Koniec przerwy',
      },
      CloseDay: {
        cardTitle: '★ Zamknij dzień',
        cardSubtitle: 'Niech trener podsumuje dzień i zaplanuje jutro.',
        start: 'Zamknij dzień',
        starting: 'Uruchamiam...',
      },
      Video: { openOnYouTube: 'Otwórz na YouTube', fallbackHeading: 'Wideo techniki' },
    }}
  >
    {ui}
  </NextIntlClientProvider>
);

const planned = {
  title: 'Heavy Pull',
  blocks: [
    {
      name: 'Główna praca',
      exercises: [
        {
          exercise_name: 'podciąganie z obciążeniem',
          target: { sets: 3, reps: 5, weight_kg: 12, rpe: 8 },
        },
      ],
    },
  ],
  estimated_duration_min: 45,
  coach_notes: 'Skup się na fazie ekscentrycznej.',
};

describe('SessionLogger', () => {
  it('prefills set rows from planned target (3 sets, reps=5, weight=12)', () => {
    const onSubmit = vi.fn();
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={onSubmit} />));
    const repsInputs = screen.getAllByPlaceholderText('powt.');
    const wInputs = screen.getAllByPlaceholderText('kg');
    expect(repsInputs).toHaveLength(3);
    expect(wInputs).toHaveLength(3);
    expect((repsInputs[0] as HTMLInputElement).value).toBe('5');
    expect((wInputs[0] as HTMLInputElement).value).toBe('12');
  });

  it('prefills RPE from target.rpe', () => {
    const onSubmit = vi.fn();
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={onSubmit} />));
    const rpeInputs = screen.getAllByPlaceholderText('RPE');
    expect(rpeInputs).toHaveLength(3);
    expect((rpeInputs[0] as HTMLInputElement).value).toBe('8');
  });

  it('toggles the RPE explainer from the column header', () => {
    const onSubmit = vi.fn();
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={onSubmit} />));
    expect(screen.queryByText(/skala 1-10/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Co to jest RPE?' }));
    expect(screen.getByText(/skala 1-10/)).toBeInTheDocument();
  });

  it('shows the coach_notes callout when present', () => {
    const onSubmit = vi.fn();
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={onSubmit} />));
    expect(screen.getByText(/Skup się na fazie ekscentrycznej/)).toBeInTheDocument();
  });

  it('submits ActualPayload shape on Zamknij dzień', () => {
    const onSubmit = vi.fn();
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={onSubmit} />));
    // Click the 'great' mood (accessible name from translation key moodGreat = 'Great' per the wrap above)
    fireEvent.click(screen.getByRole('button', { name: 'Great' }));
    fireEvent.click(screen.getByRole('button', { name: 'Zamknij dzień' }));
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        blocks: [
          expect.objectContaining({
            name: 'Główna praca',
            exercises: [
              expect.objectContaining({
                exercise_name: 'podciąganie z obciążeniem',
                sets: [
                  expect.objectContaining({ reps: 5, weight_kg: 12, rpe: 8 }),
                  expect.objectContaining({ reps: 5, weight_kg: 12, rpe: 8 }),
                  expect.objectContaining({ reps: 5, weight_kg: 12, rpe: 8 }),
                ],
              }),
            ],
          }),
        ],
        felt: 'great',
      }),
    );
  });

  it('adds a new set when "+ set" clicked', () => {
    const onSubmit = vi.fn();
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={onSubmit} />));
    fireEvent.click(screen.getByText('+ set'));
    expect(screen.getAllByPlaceholderText('powt.')).toHaveLength(4);
  });

  it('addSet carries RPE from the previous set', () => {
    const onSubmit = vi.fn();
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={onSubmit} />));
    fireEvent.click(screen.getByRole('button', { name: '+ set' }));
    const rpeInputs = screen.getAllByPlaceholderText('RPE');
    expect(rpeInputs).toHaveLength(4);
    expect((rpeInputs[3] as HTMLInputElement).value).toBe('8');
  });

  it('removes a set and submits without it', () => {
    const onSubmit = vi.fn();
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={onSubmit} />));
    const removeButtons = screen.getAllByRole('button', { name: 'Usuń set' });
    expect(removeButtons).toHaveLength(3);
    fireEvent.click(removeButtons[0]!);
    expect(screen.getAllByPlaceholderText('powt.')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Zamknij dzień' }));
    const actual = onSubmit.mock.calls[0]![0];
    expect(actual.blocks[0].exercises[0].sets).toHaveLength(2);
  });

  it('shows a labeled column header row', () => {
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={vi.fn()} />));
    expect(screen.getByText('powt.')).toBeInTheDocument();
    expect(screen.getByText('kg')).toBeInTheDocument();
    expect(screen.getByText('RPE')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ kg' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ RPE' })).not.toBeInTheDocument();
  });

  it('renders duration input instead of reps for time-based targets and submits duration_sec', () => {
    const onSubmit = vi.fn();
    const timed = {
      title: 'Izometria',
      blocks: [
        {
          name: 'Zwisy',
          exercises: [
            { exercise_name: 'Zwis na jednej ręce', target: { sets: 2, duration_sec: 20 } },
          ],
        },
      ],
      estimated_duration_min: 15,
    };
    render(wrap(<SessionLogger planItemId="pi-2" planned={timed} onSubmit={onSubmit} />));
    const durInputs = screen.getAllByPlaceholderText('czas (s)');
    expect(durInputs).toHaveLength(2);
    expect((durInputs[0] as HTMLInputElement).value).toBe('20');
    expect(screen.queryByPlaceholderText('powt.')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Zamknij dzień' }));
    const actual = onSubmit.mock.calls[0]![0];
    expect(actual.blocks[0].exercises[0].sets[0]).toEqual(
      expect.objectContaining({ duration_sec: 20 }),
    );
  });

  it('shows BOTH reps and duration columns when the target prescribes both', () => {
    const onSubmit = vi.fn();
    const both = {
      title: 'Hollow rocks',
      blocks: [
        {
          name: 'Core',
          exercises: [
            { exercise_name: 'Hollow rock', target: { sets: 2, reps: 8, duration_sec: 30 } },
          ],
        },
      ],
      estimated_duration_min: 10,
    };
    render(wrap(<SessionLogger planItemId="pi-4" planned={both} onSubmit={onSubmit} />));
    expect(screen.getAllByPlaceholderText('powt.')).toHaveLength(2);
    expect(screen.getAllByPlaceholderText('czas (s)')).toHaveLength(2);
    expect((screen.getAllByPlaceholderText('powt.')[0] as HTMLInputElement).value).toBe('8');
  });

  it('hides weight and RPE for duration-only targets until revealed', () => {
    const timed = {
      title: 'Plank',
      blocks: [
        {
          name: 'Core',
          exercises: [{ exercise_name: 'Plank', target: { sets: 3, duration_sec: 60 } }],
        },
      ],
      estimated_duration_min: 10,
    };
    render(wrap(<SessionLogger planItemId="pi-5" planned={timed} onSubmit={vi.fn()} />));
    expect(screen.queryByPlaceholderText('kg')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('RPE')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '+ kg' }));
    expect(screen.getAllByPlaceholderText('kg')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: '+ RPE' }));
    expect(screen.getAllByPlaceholderText('RPE')).toHaveLength(3);
  });

  it('shows only reps for a bodyweight reps-only target', () => {
    const bw = {
      title: 'Pull day',
      blocks: [
        {
          name: 'Główne ciągnięcie',
          exercises: [
            { exercise_name: 'podciąganie na kółkach', target: { sets: 3, reps: 8 } },
          ],
        },
      ],
      estimated_duration_min: 30,
    };
    render(wrap(<SessionLogger planItemId="pi-6" planned={bw} onSubmit={vi.fn()} />));
    expect(screen.getAllByPlaceholderText('powt.')).toHaveLength(3);
    expect(screen.queryByPlaceholderText('kg')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('RPE')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '+ kg' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '+ RPE' })).toBeInTheDocument();
  });

  it('reveals the kg column independently per exercise', () => {
    const twoEx = {
      title: 'Pull day',
      blocks: [
        {
          name: 'Główne ciągnięcie',
          exercises: [
            { exercise_name: 'podciąganie', target: { sets: 2, reps: 8 } },
            { exercise_name: 'wiosłowanie', target: { sets: 2, reps: 5 } },
          ],
        },
      ],
      estimated_duration_min: 30,
    };
    render(wrap(<SessionLogger planItemId="pi-8" planned={twoEx} onSubmit={vi.fn()} />));
    expect(screen.queryByPlaceholderText('kg')).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: '+ kg' })[0]!);
    // Only the first exercise (2 sets) reveals kg; the second still shows none.
    expect(screen.getAllByPlaceholderText('kg')).toHaveLength(2);
  });

  it('submits weight entered through the reveal affordance', () => {
    const onSubmit = vi.fn();
    const bw = {
      title: 'Pull day',
      blocks: [
        {
          name: 'Główne ciągnięcie',
          exercises: [{ exercise_name: 'podciąganie', target: { sets: 1, reps: 8 } }],
        },
      ],
      estimated_duration_min: 30,
    };
    render(wrap(<SessionLogger planItemId="pi-7" planned={bw} onSubmit={onSubmit} />));
    fireEvent.click(screen.getByRole('button', { name: '+ kg' }));
    fireEvent.change(screen.getByPlaceholderText('kg'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Zamknij dzień' }));
    const actual = onSubmit.mock.calls[0]![0];
    expect(actual.blocks[0].exercises[0].sets[0]).toEqual(
      expect.objectContaining({ reps: 8, weight_kg: 5 }),
    );
  });

  it('renders distance input for distance-based targets', () => {
    const dist = {
      title: 'Rower',
      blocks: [
        {
          name: 'Cardio',
          exercises: [{ exercise_name: 'Jazda na rowerze', target: { sets: 1, distance_m: 120000 } }],
        },
      ],
      estimated_duration_min: 300,
    };
    render(wrap(<SessionLogger planItemId="pi-3" planned={dist} onSubmit={vi.fn()} />));
    const distInputs = screen.getAllByPlaceholderText('dystans (m)');
    expect(distInputs).toHaveLength(1);
    expect((distInputs[0] as HTMLInputElement).value).toBe('120000');
  });

  it('renders an ask-coach button per exercise and reports the exercise name', () => {
    const onAskCoach = vi.fn();
    render(
      wrap(
        <SessionLogger
          planItemId="pi-1"
          planned={planned}
          onSubmit={vi.fn()}
          onAskCoach={onAskCoach}
        />,
      ),
    );
    const buttons = screen.getAllByRole('button', { name: /Zapytaj trenera/ });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]!);
    expect(onAskCoach).toHaveBeenCalledWith('podciąganie z obciążeniem');
  });

  it('omits the ask-coach button when no handler is passed', () => {
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={vi.fn()} />));
    expect(
      screen.queryByRole('button', { name: /Zapytaj trenera/ }),
    ).not.toBeInTheDocument();
  });

  const videoMap = {
    'podciąganie z obciążeniem': {
      id: 'ex-id',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      videoId: 'dQw4w9WgXcQ',
      demoStartSec: 42,
    },
  };

  it('makes the exercise name a collapsed toggle that expands the player in place', () => {
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={vi.fn()} videos={videoMap} />));
    const toggle = screen.getByRole('button', { name: 'podciąganie z obciążeniem' });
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

  it('shows no separate "wideo: technika" link', () => {
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={vi.fn()} videos={videoMap} />));
    expect(screen.queryByText(/wideo: technika/)).not.toBeInTheDocument();
  });

  it('renders the exercise name as plain text when the exercise has no map entry', () => {
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={vi.fn()} videos={{}} />));
    expect(screen.queryByRole('button', { name: 'podciąganie z obciążeniem' })).not.toBeInTheDocument();
    expect(screen.getByText('podciąganie z obciążeniem')).toBeInTheDocument();
  });

  it('autosaves a debounced draft after a set edit', () => {
    vi.useFakeTimers();
    try {
      const onDraftSave = vi.fn();
      render(
        wrap(
          <SessionLogger planItemId="pi-1" planned={planned} onSubmit={vi.fn()} onDraftSave={onDraftSave} />,
        ),
      );
      // No autosave on mount — plan prefills the user never touched must not become a draft.
      vi.advanceTimersByTime(1000);
      expect(onDraftSave).not.toHaveBeenCalled();

      const repsInputs = screen.getAllByPlaceholderText('powt.');
      fireEvent.change(repsInputs[0]!, { target: { value: '7' } });
      // Debounced: nothing yet before the delay elapses.
      expect(onDraftSave).not.toHaveBeenCalled();
      vi.advanceTimersByTime(700);
      expect(onDraftSave).toHaveBeenCalledTimes(1);
      const payload = onDraftSave.mock.calls[0]![0];
      expect(payload.blocks[0].exercises[0].sets[0].reps).toBe(7);
    } finally {
      vi.useRealTimers();
    }
  });

  it('autosaves notes and top-level fields, collapsing a burst into one draft', () => {
    vi.useFakeTimers();
    try {
      const onDraftSave = vi.fn();
      render(
        wrap(
          <SessionLogger planItemId="pi-1" planned={planned} onSubmit={vi.fn()} onDraftSave={onDraftSave} />,
        ),
      );
      fireEvent.click(screen.getByRole('button', { name: '+ notatka' }));
      fireEvent.change(screen.getByPlaceholderText('Notatka do ćwiczenia (opcjonalna)'), {
        target: { value: 'ciężko szło' },
      });
      // A second edit within the debounce window resets the timer → still one save.
      // (userNotes placeholder is 'Notatka' in this test's messages.)
      fireEvent.change(screen.getByPlaceholderText('Notatka'), {
        target: { value: 'dobra sesja' },
      });
      vi.advanceTimersByTime(700);
      expect(onDraftSave).toHaveBeenCalledTimes(1);
      const payload = onDraftSave.mock.calls[0]![0];
      expect(payload.blocks[0].exercises[0].notes).toBe('ciężko szło');
      expect(payload.user_notes).toBe('dobra sesja');
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a queued autosave when the session is finalized', () => {
    vi.useFakeTimers();
    try {
      const onDraftSave = vi.fn();
      const onSubmit = vi.fn();
      render(
        wrap(
          <SessionLogger planItemId="pi-1" planned={planned} onSubmit={onSubmit} onDraftSave={onDraftSave} />,
        ),
      );
      const repsInputs = screen.getAllByPlaceholderText('powt.');
      fireEvent.change(repsInputs[0]!, { target: { value: '7' } });
      fireEvent.click(screen.getByRole('button', { name: 'Zamknij dzień' }));
      expect(onSubmit).toHaveBeenCalledTimes(1);
      // The pending autosave must not fire after the finalize POST.
      vi.advanceTimersByTime(700);
      expect(onDraftSave).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  const detailed = {
    title: 'Trening C',
    blocks: [
      {
        name: 'Główne ciągnięcie',
        exercises: [
          {
            exercise_name: 'podciąganie na kółkach',
            target: {
              sets: 3,
              reps: 8,
              rest_sec: 180,
              notes: 'Tempo 1-0-3-0 (3 sekundy opuszczania). Rotuj kółka do podchwytu.',
            },
          },
        ],
      },
    ],
    estimated_duration_min: 45,
    warmup: { duration_min: 10, notes: 'Nadgarstki, łokcie, barki.\nKrążenia ramion.' },
    cooldown: { duration_min: 5, notes: 'Rozciąganie przedramion, wiszenie bierne.' },
  };

  it('renders the planned technique notes under the exercise', () => {
    render(wrap(<SessionLogger planItemId="pi-d" planned={detailed} onSubmit={vi.fn()} />));
    expect(screen.getByText(/Tempo 1-0-3-0/)).toBeInTheDocument();
  });

  it('renders the rest interval from target.rest_sec', () => {
    render(wrap(<SessionLogger planItemId="pi-d" planned={detailed} onSubmit={vi.fn()} />));
    expect(screen.getByText(/przerwa: 3 min/)).toBeInTheDocument();
  });

  it('shows a rest-timer start button for an exercise with rest_sec', () => {
    const withRest = {
      title: 'X',
      blocks: [
        {
          name: 'Blok',
          exercises: [{ exercise_name: 'Dead Hang', target: { sets: 2, reps: 5, rest_sec: 90 } }],
        },
      ],
      estimated_duration_min: 30,
    };
    render(wrap(<SessionLogger planItemId="pi-1" planned={withRest} onSubmit={vi.fn()} />));
    expect(
      screen.getByRole('button', { name: 'Uruchom minutnik przerwy' }),
    ).toBeInTheDocument();
  });

  it('shows no rest-timer button when rest_sec is absent', () => {
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={vi.fn()} />));
    expect(screen.queryByRole('button', { name: 'Uruchom minutnik przerwy' })).toBeNull();
  });

  it('renders the estimated session duration', () => {
    render(wrap(<SessionLogger planItemId="pi-d" planned={detailed} onSubmit={vi.fn()} />));
    expect(screen.getByText(/~45 min/)).toBeInTheDocument();
  });

  it('renders warmup and cooldown guidance cards with time budgets and no inputs', () => {
    const onSubmit = vi.fn();
    render(wrap(<SessionLogger planItemId="pi-d" planned={detailed} onSubmit={onSubmit} />));
    expect(screen.getByText(/Rozgrzewka/)).toBeInTheDocument();
    expect(screen.getByText(/~10 min/)).toBeInTheDocument();
    expect(screen.getByText(/Krążenia ramion/)).toBeInTheDocument();
    expect(screen.getByText(/Wyciszenie/)).toBeInTheDocument();
    expect(screen.getByText(/~5 min/)).toBeInTheDocument();
    expect(screen.getByText(/wiszenie bierne/)).toBeInTheDocument();
    // Guidance is not loggable: only the one work exercise has set inputs,
    // and the submitted payload contains only the work block.
    expect(screen.getAllByPlaceholderText('powt.')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Zamknij dzień' }));
    const actual = onSubmit.mock.calls[0]![0];
    expect(actual.blocks).toHaveLength(1);
    expect(actual).not.toHaveProperty('warmup');
    expect(actual).not.toHaveProperty('cooldown');
  });

  it('renders sub-2-minute guidance budgets in minutes, not seconds', () => {
    const short = {
      ...detailed,
      warmup: { duration_min: 1, notes: 'Krótka rozgrzewka.' },
    };
    render(wrap(<SessionLogger planItemId="pi-s" planned={short} onSubmit={vi.fn()} />));
    expect(screen.getByText(/Rozgrzewka · ~1 min/)).toBeInTheDocument();
    expect(screen.queryByText(/60 s/)).not.toBeInTheDocument();
  });

  it('keeps guidance and duration from the mount-time plan snapshot on prop drift', () => {
    // Mid-session update_plan_item refreshes the `planned` prop, but the logger
    // state is a mount-time snapshot (documented v1 limitation). ALL planned
    // rendering must come from the same snapshot — a half-updated view would
    // show the new warmup next to the old exercise targets.
    const { rerender } = render(
      wrap(<SessionLogger planItemId="pi-d" planned={detailed} onSubmit={vi.fn()} />),
    );
    const updated = {
      ...detailed,
      estimated_duration_min: 60,
      warmup: { duration_min: 20, notes: 'ZUPEŁNIE inna rozgrzewka.' },
    };
    rerender(wrap(<SessionLogger planItemId="pi-d" planned={updated} onSubmit={vi.fn()} />));
    expect(screen.getByText(/~45 min/)).toBeInTheDocument();
    expect(screen.getByText(/Krążenia ramion/)).toBeInTheDocument();
    expect(screen.queryByText(/inna rozgrzewka/)).not.toBeInTheDocument();
  });

  it('renders no warmup/cooldown cards or duration chip when absent from the plan', () => {
    render(wrap(<SessionLogger planItemId="pi-1" planned={{ ...planned, estimated_duration_min: undefined as unknown as number }} onSubmit={vi.fn()} />));
    expect(screen.queryByText(/Rozgrzewka/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Wyciszenie/)).not.toBeInTheDocument();
    expect(screen.queryByText(/~\d+ min/)).not.toBeInTheDocument();
  });

  it('per-exercise notes hide behind a reveal and land in the submitted payload', () => {
    const onSubmit = vi.fn();
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={onSubmit} />));
    expect(screen.queryByPlaceholderText('Notatka do ćwiczenia (opcjonalna)')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '+ notatka' }));
    fireEvent.change(screen.getByPlaceholderText('Notatka do ćwiczenia (opcjonalna)'), {
      target: { value: 'ławka za wysoko' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Zamknij dzień' }));
    const actual = onSubmit.mock.calls[0]![0];
    expect(actual.blocks[0].exercises[0].notes).toBe('ławka za wysoko');
  });

  it('seeds state from a stored draft (sets, notes, top-level fields)', () => {
    const onSubmit = vi.fn();
    const draft = {
      blocks: [
        {
          name: 'Główna praca',
          exercises: [
            {
              exercise_name: 'podciąganie z obciążeniem',
              sets: [{ reps: 4, weight_kg: 14, rpe: 9 }],
              completed: true,
              notes: 'ciężko',
            },
          ],
        },
      ],
      felt: 'good' as const,
      duration_min: 38,
      user_notes: 'dobra sesja',
    };
    render(
      wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={onSubmit} draft={draft} />),
    );
    // Draft wins over plan prefills: 1 set with the drafted values, not 3 planned sets.
    const repsInputs = screen.getAllByPlaceholderText('powt.');
    expect(repsInputs).toHaveLength(1);
    expect((repsInputs[0] as HTMLInputElement).value).toBe('4');
    expect((screen.getByPlaceholderText('Notatka do ćwiczenia (opcjonalna)') as HTMLTextAreaElement).value).toBe('ciężko');
    expect((screen.getByDisplayValue('38') as HTMLInputElement).value).toBe('38');
    expect((screen.getByDisplayValue('dobra sesja') as HTMLTextAreaElement).value).toBe('dobra sesja');
  });

  it('shows a visible column for a draft-restored weight the plan target never prescribed', () => {
    const onSubmit = vi.fn();
    const bw = {
      title: 'Pull day',
      blocks: [
        {
          name: 'Główne ciągnięcie',
          exercises: [{ exercise_name: 'podciąganie', target: { sets: 1, reps: 8 } }],
        },
      ],
      estimated_duration_min: 30,
    };
    const draft = {
      blocks: [
        {
          name: 'Główne ciągnięcie',
          exercises: [
            { exercise_name: 'podciąganie', sets: [{ reps: 8, weight_kg: 5 }] },
          ],
        },
      ],
    };
    render(
      wrap(<SessionLogger planItemId="pi-9" planned={bw} onSubmit={onSubmit} draft={draft} />),
    );
    // The bodyweight target has no weight, but the draft seeded weight_kg=5: the column
    // must be visible (not a hidden prefill the user can't see) and editable.
    const wInput = screen.getByPlaceholderText('kg') as HTMLInputElement;
    expect(wInput.value).toBe('5');
    fireEvent.click(screen.getByRole('button', { name: 'Zamknij dzień' }));
    const actual = onSubmit.mock.calls[0]![0];
    expect(actual.blocks[0].exercises[0].sets[0]).toEqual(
      expect.objectContaining({ reps: 8, weight_kg: 5 }),
    );
  });

  it('keeps a draft-restored note textarea mounted after the user clears it', () => {
    const bw = {
      title: 'Pull day',
      blocks: [
        {
          name: 'Główne ciągnięcie',
          exercises: [{ exercise_name: 'podciąganie', target: { sets: 1, reps: 8 } }],
        },
      ],
      estimated_duration_min: 30,
    };
    const draft = {
      blocks: [
        {
          name: 'Główne ciągnięcie',
          exercises: [{ exercise_name: 'podciąganie', sets: [{ reps: 8 }], notes: 'ławka za wysoko' }],
        },
      ],
    };
    render(wrap(<SessionLogger planItemId="pi-n" planned={bw} onSubmit={vi.fn()} draft={draft} />));
    const ta = screen.getByPlaceholderText('Notatka do ćwiczenia (opcjonalna)') as HTMLTextAreaElement;
    expect(ta.value).toBe('ławka za wysoko');
    // Clearing the note must not unmount its textarea mid-edit.
    fireEvent.change(ta, { target: { value: '' } });
    expect(screen.getByPlaceholderText('Notatka do ćwiczenia (opcjonalna)')).toBeInTheDocument();
  });

  it('wraps each exercise card and the tail block in focus-scroll snap units', () => {
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={vi.fn()} />));
    // The exercise card lives inside a snap-align unit.
    const exUnit = snapUnitOf(screen.getByText('podciąganie z obciążeniem'));
    expect(exUnit).not.toBeNull();
    // Tail content (session notes + close CTA) shares ONE snap unit, distinct from the card's.
    const notesUnit = snapUnitOf(screen.getByPlaceholderText('Notatka'));
    const closeUnit = snapUnitOf(screen.getByRole('button', { name: 'Zamknij dzień' }));
    expect(notesUnit).not.toBeNull();
    expect(notesUnit).toBe(closeUnit);
    expect(notesUnit).not.toBe(exUnit);
  });

  it('keeps a draft-restored off-plan RPE column visible after the user clears it', () => {
    const bw = {
      title: 'Pull day',
      blocks: [
        {
          name: 'Główne ciągnięcie',
          // target prescribes NO rpe
          exercises: [{ exercise_name: 'podciąganie', target: { sets: 1, reps: 8 } }],
        },
      ],
      estimated_duration_min: 30,
    };
    const draft = {
      blocks: [
        {
          name: 'Główne ciągnięcie',
          exercises: [{ exercise_name: 'podciąganie', sets: [{ reps: 8, rpe: 7 }] }],
        },
      ],
    };
    render(wrap(<SessionLogger planItemId="pi-r" planned={bw} onSubmit={vi.fn()} draft={draft} />));
    const rpe = screen.getByPlaceholderText('RPE') as HTMLInputElement;
    expect(rpe.value).toBe('7');
    // Clearing the RPE value must not hide the (revealed-at-mount) column.
    fireEvent.change(rpe, { target: { value: '' } });
    expect(screen.getByPlaceholderText('RPE')).toBeInTheDocument();
  });
});

// First-run hints use the real pl.json messages (and a scoped fetch stub) so the
// assertions match the production copy, not the hand-rolled fixture above.
const wrapReal = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>{ui}</NextIntlClientProvider>
);

const plannedHints: PlannedPayload = {
  title: 'X',
  blocks: [{ name: 'B', exercises: [{ exercise_name: 'podciąganie', target: { sets: 1, reps: 5 } }] }],
  estimated_duration_min: 10,
};

describe('SessionLogger first-run hints', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the autosave hint when showAutosaveHint is true', () => {
    render(wrapReal(<SessionLogger planItemId="x" planned={plannedHints} onSubmit={() => {}} showAutosaveHint />));
    expect(screen.getByText(messages.Today.autosaveHint)).toBeInTheDocument();
  });

  it('hides the autosave hint by default', () => {
    render(wrapReal(<SessionLogger planItemId="x" planned={plannedHints} onSubmit={() => {}} />));
    expect(screen.queryByText(messages.Today.autosaveHint)).not.toBeInTheDocument();
  });

  it('shows the close-day hint when showCloseDayHint is true', () => {
    render(wrapReal(<SessionLogger planItemId="x" planned={plannedHints} onSubmit={() => {}} showCloseDayHint />));
    expect(screen.getByText(messages.Today.closeDayHint)).toBeInTheDocument();
  });
});
