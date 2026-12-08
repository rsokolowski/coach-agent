import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { TodayClient } from '@/ui/today/TodayClient';
import type { PlanItemRow } from '@/ui/today/PlanItemCard';
import type { PlanItemReadonlyRow } from '@/ui/plan/PlanItemReadonly';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

function withIntl(node: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="pl" messages={messages}>
      {node}
    </NextIntlClientProvider>
  );
}

const plannedItem: PlanItemRow = {
  id: 'a1b2c3d4-1111-4222-8333-444455556666',
  type: 'session',
  status: 'planned',
  planned: {
    title: 'Heavy Pull',
    blocks: [
      {
        name: 'Główna praca',
        exercises: [{ exercise_name: 'podciąganie', target: { sets: 1, reps: 5 } }],
      },
    ],
    estimated_duration_min: 45,
  },
};

// A logged-but-not-yet-closed day: the standalone close card's real remaining job is the
// close-retry path (a done session whose close_day job failed / was aborted).
const doneItem: PlanItemRow = {
  ...plannedItem,
  status: 'done',
  actual: { blocks: [{ name: 'Główna praca', exercises: [{ exercise_name: 'podciąganie', sets: [{ reps: 5 }] }] }] },
};

const okJson = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

// The headless useJobDone watcher opens the job SSE; serve a stream that stays open and
// emits nothing (a still-running job) so it never settles — keeps the "in flight" state
// for assertions. (A closed stream would now settle via the EOF path.)
const idleStream = () => new Response(new ReadableStream({ start() {} }), { status: 200 });

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/jobs/running') return okJson({ jobs: [] });
      if (String(url).includes('/stream')) return idleStream();
      if (url === '/api/sessions' && init?.method === 'POST') return okJson({ ok: true, job_id: 'close-job-1' });
      if (url === '/api/day/close') return okJson({ ok: true, job_id: 'job-abc' });
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('TodayClient', () => {
  it('manual close: card posts /api/day/close, shows the processing toast, hides the card', async () => {
    render(withIntl(<TodayClient items={[doneItem]} today="2026-06-11" />));
    fireEvent.click(screen.getByRole('button', { name: 'Zamknij dzień' }));
    await waitFor(() =>
      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        '/api/day/close',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ date: '2026-06-11' }) }),
      ),
    );
    // No streaming drawer — a transient toast announces the background work, and the
    // close CTA disappears while the job runs.
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/Trener analizuje/));
    expect(screen.queryByRole('button', { name: 'Zamknij dzień' })).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('logging the session POSTs once to /api/sessions (no close_day flag), then shows the processing toast', async () => {
    render(withIntl(<TodayClient items={[plannedItem]} today="2026-06-11" />));
    fireEvent.click(screen.getByRole('button', { name: 'Zamknij dzień' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/Trener analizuje/));
    // Ignore the background poll and the headless completion-watcher SSE.
    const calls = vi
      .mocked(fetch)
      .mock.calls.filter(([u]) => u !== '/api/jobs/running' && !String(u).includes('/stream'))
      .map(([u, i]) => `${(i as RequestInit)?.method} ${u}`);
    expect(calls).toEqual(['POST /api/sessions']);
    const sessionsCall = vi.mocked(fetch).mock.calls.find(([u]) => u === '/api/sessions')!;
    const body = JSON.parse(sessionsCall[1]!.body as string) as Record<string, unknown>;
    // Finalize = close: the server enqueues close_day off the finalize itself, so the
    // client no longer sends a close_day flag.
    expect(body.plan_item_id).toBeDefined();
    expect(body).not.toHaveProperty('close_day');
  });

  it('combined CTA offers no save-without-close escape hatch', () => {
    // The old "Zapisz bez zamykania dnia" link finalized the session (session_review
    // feedback) while leaving the day open — indistinguishable from a close. It's gone:
    // the only/last session has exactly one action, and it closes the day.
    render(withIntl(<TodayClient items={[plannedItem]} today="2026-06-11" />));
    expect(screen.queryByRole('button', { name: 'Zapisz bez zamykania dnia' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Zakończ sesję' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Zamknij dzień' })).toHaveLength(1);
  });

  it('combined CTA without job_id in the response alerts but still saves', async () => {
    vi.stubGlobal('alert', vi.fn());
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/jobs/running') return okJson({ jobs: [] });
        if (url === '/api/sessions' && init?.method === 'POST') return okJson({ ok: true });
        throw new Error(`unexpected fetch ${url}`);
      }),
    );
    render(withIntl(<TodayClient items={[plannedItem]} today="2026-06-11" />));
    fireEvent.click(screen.getByRole('button', { name: 'Zamknij dzień' }));
    await waitFor(() =>
      expect(vi.mocked(alert)).toHaveBeenCalledWith(
        expect.stringContaining('nie udało się uruchomić zamykania dnia'),
      ),
    );
    // No job_id adopted → no close in flight → no processing toast.
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('save failure alerts and never fires close', async () => {
    vi.stubGlobal('alert', vi.fn());
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/jobs/running') return okJson({ jobs: [] });
        if (url === '/api/sessions' && init?.method === 'POST') throw new Error('offline');
        if (url === '/api/day/close') return okJson({ ok: true, job_id: 'job-abc' });
        throw new Error(`unexpected fetch ${url}`);
      }),
    );
    render(withIntl(<TodayClient items={[plannedItem]} today="2026-06-11" />));
    fireEvent.click(screen.getByRole('button', { name: 'Zamknij dzień' }));
    await waitFor(() => expect(vi.mocked(alert)).toHaveBeenCalled());
    const urls = vi.mocked(fetch).mock.calls.map(([u]) => u);
    expect(urls).not.toContain('/api/day/close');
    // The save failed → no close in flight → no processing toast.
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('single planned item shows one combined close CTA, no standalone card, no plain finalize', () => {
    render(withIntl(<TodayClient items={[plannedItem]} today="2026-06-11" />));
    // Combined CTA and standalone card both read "Zamknij dzień" — exactly one renders.
    expect(screen.getAllByRole('button', { name: 'Zamknij dzień' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Zakończ sesję' })).not.toBeInTheDocument();
    // The combined CTA carries the banner copy.
    expect(screen.getByText('Niech trener podsumuje dzień i zaplanuje jutro.')).toBeInTheDocument();
  });

  it('hides the standalone close card on an empty day (nothing planned)', () => {
    render(withIntl(<TodayClient items={[]} today="2026-06-11" />));
    expect(screen.queryByRole('button', { name: 'Zamknij dzień' })).not.toBeInTheDocument();
    // The empty day shows the actionable CTA card, not a standalone close card.
    expect(screen.getByText(messages.Today.empty)).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: messages.Today.emptyCta }),
    ).toBeInTheDocument();
  });

  it('keeps the standalone card on an all-done day (close-retry path)', () => {
    render(withIntl(<TodayClient items={[doneItem]} today="2026-06-11" />));
    expect(screen.getByRole('button', { name: 'Zamknij dzień' })).toBeInTheDocument();
  });

  it('closed day: renders the trainer summary, no close CTAs, sessions read-only', () => {
    const doneItem: PlanItemRow = {
      ...plannedItem,
      status: 'done',
      actual: { blocks: [{ name: 'Główna praca', exercises: [{ exercise_name: 'podciąganie', sets: [{ reps: 5 }] }] }] },
    };
    render(withIntl(<TodayClient items={[doneItem]} today="2026-06-11" daySummary="**Dobry dzień!** Jutro luźniej." />));
    expect(screen.getByText('Komentarz trenera')).toBeInTheDocument();
    expect(screen.getByText('Dobry dzień!')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Zamknij dzień' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Zakończ sesję' })).not.toBeInTheDocument();
  });

  it('closed day with a still-planned item shows no logger (fully read-only)', () => {
    render(
      withIntl(
        <TodayClient
          items={[plannedItem]}
          today="2026-06-11"
          daySummary="**Zamknięte.** Do jutra."
        />,
      ),
    );
    expect(screen.getByText('Zamknięte.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Zakończ sesję' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Zamknij dzień' })).not.toBeInTheDocument();
  });

  it('hides the close CTA while a close_day job runs, then recovers when it ends', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url === '/api/jobs/running') {
            calls += 1;
            // First poll: a close_day job is running for today. Subsequent polls: gone.
            return calls === 1
              ? okJson({ jobs: [{ id: 'close-x', type: 'close_day', date: '2026-06-11' }] })
              : okJson({ jobs: [] });
          }
          if (String(url).includes('/stream')) return idleStream();
          throw new Error(`unexpected fetch ${url}`);
        }),
      );
      render(withIntl(<TodayClient items={[doneItem]} today="2026-06-11" />));
      // First poll resolves → job adopted → close in flight → the CTA is hidden.
      await vi.waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Zamknij dzień' })).not.toBeInTheDocument(),
      );
      // Advance past the 5s poll so the job-gone response lands → CTA returns (retry path).
      await vi.advanceTimersByTimeAsync(5000);
      await vi.waitFor(() =>
        expect(screen.getByRole('button', { name: 'Zamknij dzień' })).toBeInTheDocument(),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('unclosed days banner: shows when there are unclosed days and the day is open', () => {
    render(
      withIntl(
        <TodayClient
          items={[]}
          today="2026-06-11"
          unclosedCount={2}
          unclosedEarliestLabel="9 czerwca"
        />,
      ),
    );
    expect(screen.getByText('Domknijmy ostatnie dni')).toBeInTheDocument();
    expect(screen.getByText(/2 niezamknięte dni od 9 czerwca/)).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Opowiedz trenerowi' });
    expect(link).toHaveAttribute('href', '/chat?reconcile=1');
  });

  it('unclosed days banner: resumed variant deep-links to the goal-aware resume opener', () => {
    render(
      withIntl(
        <TodayClient
          items={[]}
          today="2026-06-11"
          unclosedCount={2}
          unclosedEarliestLabel="9 czerwca"
          resumed
        />,
      ),
    );
    expect(screen.getByText('Wracamy do celu')).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Wróć do celu' });
    expect(link).toHaveAttribute('href', '/chat?reconcile=resume');
  });

  it('unclosed days banner: shows even when today is already closed, if past days are unclosed', () => {
    // The banner is about PAST unclosed days, orthogonal to whether today is closed.
    // Closing today must not hide the only entry point to the comeback/reconcile flow.
    render(
      withIntl(
        <TodayClient
          items={[]}
          today="2026-06-11"
          daySummary="**Zamknięte.** Do jutra."
          unclosedCount={2}
          unclosedEarliestLabel="9 czerwca"
        />,
      ),
    );
    expect(screen.getByText('Domknijmy ostatnie dni')).toBeInTheDocument();
  });

  it('unclosed days banner: hidden when there are no unclosed days', () => {
    render(
      withIntl(
        <TodayClient items={[]} today="2026-06-11" unclosedCount={0} unclosedEarliestLabel={undefined} />,
      ),
    );
    expect(screen.queryByText('Domknijmy ostatnie dni')).not.toBeInTheDocument();
  });

  it('close start without job_id surfaces an error instead of going quiet', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/jobs/running') return okJson({ jobs: [] });
        if (url === '/api/day/close') return okJson({ ok: true });
        throw new Error(`unexpected fetch ${url}`);
      }),
    );
    render(withIntl(<TodayClient items={[doneItem]} today="2026-06-11" />));
    fireEvent.click(screen.getByRole('button', { name: 'Zamknij dzień' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/job_id/));
    // No job adopted → no processing toast.
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

const upcoming: PlanItemReadonlyRow = {
  id: 'd4e5f6a7-4444-4555-8666-777788889999',
  type: 'work',
  status: 'planned',
  planned: {
    title: 'Pull A (upcoming)',
    blocks: [{ name: 'Główna', exercises: [{ exercise_name: 'podciąganie', target: { sets: 3, reps: 5 } }] }],
    estimated_duration_min: 30,
  },
};

describe('TodayClient adaptive landing', () => {
  it('shows the upcoming view when today is empty but a future training day exists', () => {
    render(
      withIntl(
        <TodayClient items={[]} today="2026-06-29" upcoming={upcoming} upcomingDate="2026-07-02" />,
      ),
    );
    expect(screen.getByText(/Najbliższy trening:/)).toBeInTheDocument();
    expect(screen.getByText('Pull A (upcoming)')).toBeInTheDocument();
    // The dead-end empty-CTA must NOT render in this state.
    expect(screen.queryByRole('link', { name: messages.Today.emptyCta })).not.toBeInTheDocument();
  });

  it('falls back to the empty-CTA when there is no upcoming training', () => {
    render(withIntl(<TodayClient items={[]} today="2026-06-29" upcoming={null} />));
    expect(screen.getByRole('link', { name: messages.Today.emptyCta })).toBeInTheDocument();
    expect(screen.queryByText(/Najbliższy trening:/)).not.toBeInTheDocument();
  });
});
