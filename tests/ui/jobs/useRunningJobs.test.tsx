import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useRunningJobs, isBackgroundJob } from '@/ui/jobs/useRunningJobs';

// The hook polls /api/jobs/running. We stub fetch and count how many times the running-jobs
// endpoint is hit, so we can assert that refetch() forces an immediate extra poll tick.
let runningJobsFetches = 0;
let jobsResponse: { id: string; type: string; date: string | null; status: string }[] = [];

beforeEach(() => {
  runningJobsFetches = 0;
  jobsResponse = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (typeof url === 'string' && url.includes('/api/jobs/running')) {
        runningJobsFetches += 1;
        return new Response(JSON.stringify({ jobs: jobsResponse }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useRunningJobs — refetch()', () => {
  it('forces an immediate extra poll tick (does not wait for the idle backoff)', async () => {
    // A long idle backoff so the ONLY way a second poll happens within the test is via refetch().
    const { result } = renderHook(() => useRunningJobs(20, 100000));

    // The mount poll fired once.
    await waitFor(() => expect(runningJobsFetches).toBe(1));

    // refetch() must drive an immediate second poll, not wait out the 100 s idle backoff.
    act(() => {
      result.current.refetch();
    });
    await waitFor(() => expect(runningJobsFetches).toBe(2));
  });

  it('refetch() catches a job that appeared after the first (empty) poll and re-enters fast cadence', async () => {
    // Mount poll sees nothing → would back off to the long idle interval.
    const { result } = renderHook(() => useRunningJobs(20, 100000));
    await waitFor(() => expect(runningJobsFetches).toBe(1));
    expect(result.current.jobs).toHaveLength(0);

    // A job is enqueued AFTER the first empty poll; without refetch the idle backoff (100 s)
    // would hide it. refetch() forces a tick that observes it.
    jobsResponse = [{ id: 'c1', type: 'comeback_turn', date: null, status: 'pending' }];
    act(() => {
      result.current.refetch();
    });
    await waitFor(() => expect(result.current.jobs).toHaveLength(1));
    expect(result.current.jobs[0]!.type).toBe('comeback_turn');

    // hasJobs is now true → the next tick uses the fast pollMs (20 ms), not the idle backoff,
    // so polls keep coming. Snapshot the count, then assert it climbs without another refetch.
    const before = runningJobsFetches;
    await waitFor(() => expect(runningJobsFetches).toBeGreaterThan(before));
  });
});

describe('isBackgroundJob', () => {
  it('is true for the background coach jobs and false for chat_turn / others', () => {
    expect(isBackgroundJob('close_day')).toBe(true);
    expect(isBackgroundJob('comeback_turn')).toBe(true);
    expect(isBackgroundJob('chat_turn')).toBe(false);
    expect(isBackgroundJob('exercise_research')).toBe(false);
  });
});
