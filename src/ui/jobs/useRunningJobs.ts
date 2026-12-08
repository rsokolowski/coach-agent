'use client';

import { useEffect, useRef, useState } from 'react';

export type RunningJob = {
  id: string;
  type: string;
  date: string | null;
  // The job's lifecycle state from the running poll (#5): `pending` (queued, not yet claimed)
  // vs `running` (a worker is on it). The queue list (Task 5) renders the distinction.
  status: 'pending' | 'running';
};

// Background coach jobs: the ones that deliver their reply through the proactive poller and
// drive the chat surface's "working" / background-strip / queue affordances. close_day and the
// background comeback opener qualify; a chat_turn is the LIVE in-bubble turn (its own surface),
// so it's excluded. Single source of truth — ChatPanel filters all three lists through this.
export function isBackgroundJob(type: string): boolean {
  return type === 'close_day' || type === 'comeback_turn';
}

function sameJobs(a: RunningJob[], b: RunningJob[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.id !== y.id || x.type !== y.type || x.date !== y.date || x.status !== y.status) return false;
  }
  return true;
}

// Polls /api/jobs/running while the tab is visible. While a coach job runs we poll
// at `pollMs` (the pill needs to feel live); idle, we back off to `idlePollMs` to
// cut churn. A return-to-visible fires an immediate tick so the pill is fresh.
export function useRunningJobs(pollMs = 5000, idlePollMs = 20000) {
  const [jobs, setJobs] = useState<RunningJob[]>([]);
  // A stable handle to the effect's `startChain` so callers can force an immediate poll tick
  // (e.g. right after enqueuing a background job, to break the idle backoff before the job
  // would otherwise run-and-finish inside one 20 s idle gap). Set inside the effect; the
  // returned refetch() closes over the ref, not the closure, so it survives re-renders.
  const startChainRef = useRef<() => void>(() => {});

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    // Drives the next tick's cadence without re-reading possibly-stale state.
    let hasJobs = false;
    // A `tick` may still be awaiting its fetch when an immediate tick is forced
    // (visibilitychange). Each tick captures the generation it was started in;
    // only the current generation is allowed to re-schedule, so a superseded
    // in-flight tick can't fork a second, orphaned poll chain.
    let generation = 0;

    function schedule(gen: number) {
      if (cancelled || gen !== generation) return;
      timer = setTimeout(() => tick(gen), hasJobs ? pollMs : idlePollMs);
    }

    async function tick(gen: number) {
      if (document.visibilityState === 'visible') {
        try {
          const resp = await fetch('/api/jobs/running');
          if (resp.ok) {
            const data = (await resp.json()) as { jobs?: RunningJob[] };
            const next = data.jobs ?? [];
            hasJobs = next.length > 0;
            // Preserve referential identity when nothing changed so consumers
            // (effects keyed on the array) don't re-run every poll.
            if (!cancelled && gen === generation) {
              setJobs((prev) => (sameJobs(prev, next) ? prev : next));
            }
          }
        } catch {
          /* transient network failure — keep last known state */
        }
      }
      schedule(gen);
    }

    function startChain() {
      // Bump the generation so any in-flight tick from the prior chain becomes
      // stale (won't re-schedule), then start fresh.
      generation += 1;
      if (timer) clearTimeout(timer);
      void tick(generation);
    }

    const onVisible = () => {
      if (document.visibilityState === 'visible') startChain();
    };
    document.addEventListener('visibilitychange', onVisible);

    // Publish startChain so refetch() can force an immediate tick (bumps the generation +
    // ticks now, then re-enters fast cadence once a job appears — same path as a return-to-
    // visible). Reset to a no-op on cleanup so a post-unmount refetch can't poll.
    startChainRef.current = startChain;
    startChain();
    return () => {
      cancelled = true;
      startChainRef.current = () => {};
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [pollMs, idlePollMs]);

  return { jobs, refetch: () => startChainRef.current() };
}
