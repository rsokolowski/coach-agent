import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/server/db/client', () => ({ db: {} }));

const getVideosBySlugs = vi.fn();
const getVideoByNamePl = vi.fn();
vi.mock('@/server/exercises/store', async (importOriginal) => ({
  // Keep the real normalizeExerciseName (pure) so the fallback's name key matches prod.
  ...(await importOriginal<object>()),
  getVideosBySlugs: (...a: unknown[]) => getVideosBySlugs(...a),
  getVideoByNamePl: (...a: unknown[]) => getVideoByNamePl(...a),
}));

const triggerOnDemandResearch = vi.fn().mockResolvedValue(undefined);
vi.mock('@/server/exercises/trigger', () => ({
  triggerOnDemandResearch: (...a: unknown[]) => triggerOnDemandResearch(...a),
}));

import {
  fetchExerciseVideosTool,
  runFetchExerciseVideos,
  MAX_FETCH_EXERCISES,
} from '@/server/agent/tools/exercises';
import type { ToolContext } from '@/server/agent/types';

const ctx: ToolContext = { userId: 'u1', invocationContext: 'chat' };

// A controllable fake clock/sleep: now() returns a value that each sleep() advances by the
// requested ms. Lets a test assert "stopped after exactly the timeout budget" with no real
// wall-clock waiting.
function fakeDeps(start = 0) {
  let t = start;
  const sleeps: number[] = [];
  return {
    sleeps,
    elapsed: () => t - start,
    deps: {
      now: () => t,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        t += ms;
      },
    },
  };
}

function doneRow(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'ev-1',
    slug: 'pull-up',
    namePl: 'podciąganie',
    descriptionPl: null,
    videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    videoTitle: 'Tutorial',
    videoAuthor: 'Coach',
    demoStartSec: 42,
    researchStatus: 'done',
    researchAttempts: 1,
    createdBy: 'u1',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  };
}

function pendingRow(slug: string, namePl: string) {
  return doneRow({ slug, namePl, videoUrl: null, videoTitle: null, videoAuthor: null, demoStartSec: 0, researchStatus: 'pending' });
}

beforeEach(() => {
  vi.clearAllMocks();
  triggerOnDemandResearch.mockResolvedValue(undefined);
});

describe('fetch_exercise_videos', () => {
  it('rejects an empty exercises array', async () => {
    await expect(fetchExerciseVideosTool.execute({ exercises: [] }, ctx)).rejects.toThrow();
  });

  it('rejects a batch larger than MAX_FETCH_EXERCISES', async () => {
    const exercises = Array.from({ length: MAX_FETCH_EXERCISES + 1 }, (_, i) => ({ name: `ex-${i}` }));
    await expect(fetchExerciseVideosTool.execute({ exercises }, ctx)).rejects.toThrow();
  });

  it('cache hit → instant videos[] ready, no research enqueued', async () => {
    getVideosBySlugs.mockResolvedValueOnce([doneRow()]);
    const { deps, sleeps } = fakeDeps();

    const result = (await runFetchExerciseVideos(
      { exercises: [{ name: 'podciąganie', slug: 'pull-up' }] },
      ctx,
      deps,
    )) as { videos: unknown[]; results: unknown[] };

    expect(triggerOnDemandResearch).not.toHaveBeenCalled();
    expect(sleeps).toEqual([]); // no poll loop
    expect(result.videos).toEqual([
      { slug: 'pull-up', namePl: 'podciąganie', videoId: 'dQw4w9WgXcQ', startSec: 42, title: 'Tutorial', author: 'Coach' },
    ]);
    expect(result.results).toEqual([{ name: 'podciąganie', slug: 'pull-up', status: 'ready' }]);
  });

  it('name-only miss falls back to getVideoByNamePl', async () => {
    getVideosBySlugs.mockResolvedValueOnce([]); // slug miss
    getVideoByNamePl.mockResolvedValueOnce(doneRow({ slug: 'pull-up-overhand', namePl: 'podciąganie nachwytem' }));
    const { deps } = fakeDeps();

    const result = (await runFetchExerciseVideos(
      { exercises: [{ name: 'Podciąganie  nachwytem' }] },
      ctx,
      deps,
    )) as { videos: Array<{ slug: string }>; results: Array<{ status: string }> };

    expect(getVideoByNamePl).toHaveBeenCalledWith('podciąganie nachwytem');
    expect(result.results[0]!.status).toBe('ready');
    expect(result.videos[0]!.slug).toBe('pull-up-overhand');
    expect(triggerOnDemandResearch).not.toHaveBeenCalled();
  });

  it('name-only miss on a PENDING row under a divergent slug → research+poll key on the ROW slug', async () => {
    // The library has a PENDING row under an agent-authored English slug 'pull-up-overhand'.
    // A name-only request slugifies to 'podciaganie-nachwytem' (a miss in the batch read);
    // the namePl fallback finds the pending row. Research + poll must key on the ROW's slug,
    // not the requested slug — otherwise we double-research and poll a slug that never resolves.
    const rowNamePl = 'podciąganie nachwytem';
    getVideosBySlugs
      .mockResolvedValueOnce([]) // initial batch read for 'podciaganie-nachwytem' → miss
      .mockResolvedValueOnce([doneRow({ slug: 'pull-up-overhand', namePl: rowNamePl })]); // poll → done
    getVideoByNamePl.mockResolvedValueOnce(pendingRow('pull-up-overhand', rowNamePl));
    const { deps, sleeps } = fakeDeps();

    const result = (await runFetchExerciseVideos(
      { exercises: [{ name: 'Podciąganie nachwytem' }] },
      ctx,
      deps,
    )) as { videos: Array<{ slug: string }>; results: Array<{ status: string }> };

    // Research keyed on the ROW slug, not the slugify(name) miss.
    expect(triggerOnDemandResearch).toHaveBeenCalledWith('u1', [
      { slug: 'pull-up-overhand', namePl: rowNamePl },
    ]);
    // Poll re-read also keyed on the row slug.
    expect(getVideosBySlugs).toHaveBeenLastCalledWith(['pull-up-overhand']);
    expect(sleeps).toEqual([1000]);
    expect(result.results[0]!.status).toBe('ready');
    expect(result.videos[0]!.slug).toBe('pull-up-overhand');
  });

  it('miss resolving at poll N → enqueues, polls, returns ready with server-derived videoId/startSec', async () => {
    // Initial batch read: a pending row. Fallback by name also miss. Then the poll re-reads:
    // first tick still pending, second tick resolved to done.
    getVideosBySlugs
      .mockResolvedValueOnce([pendingRow('pull-up', 'podciąganie')]) // initial
      .mockResolvedValueOnce([pendingRow('pull-up', 'podciąganie')]) // poll tick 1
      .mockResolvedValueOnce([doneRow()]); // poll tick 2 → done
    getVideoByNamePl.mockResolvedValue(null);
    const { deps, sleeps } = fakeDeps();

    const result = (await runFetchExerciseVideos(
      { exercises: [{ name: 'podciąganie', slug: 'pull-up' }] },
      ctx,
      deps,
    )) as { videos: Array<{ videoId: string; startSec: number }>; results: Array<{ status: string }> };

    expect(triggerOnDemandResearch).toHaveBeenCalledWith('u1', [{ slug: 'pull-up', namePl: 'podciąganie' }]);
    expect(sleeps).toEqual([1000, 1000]); // polled twice before resolving
    expect(result.results[0]!.status).toBe('ready');
    expect(result.videos[0]).toEqual({
      slug: 'pull-up',
      namePl: 'podciąganie',
      videoId: 'dQw4w9WgXcQ',
      startSec: 42,
      title: 'Tutorial',
      author: 'Coach',
    });
  });

  it('miss never resolving → preparing after exactly the timeout budget; research left enqueued', async () => {
    getVideosBySlugs.mockResolvedValue([pendingRow('pull-up', 'podciąganie')]); // always pending
    getVideoByNamePl.mockResolvedValue(null);
    const { deps, sleeps } = fakeDeps();

    const result = (await runFetchExerciseVideos(
      { exercises: [{ name: 'podciąganie', slug: 'pull-up' }] },
      ctx,
      deps,
    )) as { videos: unknown[]; results: Array<{ status: string }> };

    expect(triggerOnDemandResearch).toHaveBeenCalledTimes(1);
    // 15000ms budget / 1000ms interval = 15 polls, no more.
    expect(sleeps.length).toBe(15);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(15000);
    expect(result.videos).toEqual([]);
    expect(result.results[0]!.status).toBe('preparing');
  });

  it('no_video / failed rows → unavailable, no research enqueued', async () => {
    getVideosBySlugs.mockResolvedValueOnce([
      doneRow({ slug: 'a', namePl: 'A', videoUrl: null, researchStatus: 'no_video' }),
      doneRow({ slug: 'b', namePl: 'B', videoUrl: null, researchStatus: 'failed' }),
    ]);
    getVideoByNamePl.mockResolvedValue(null);
    const { deps, sleeps } = fakeDeps();

    const result = (await runFetchExerciseVideos(
      { exercises: [{ name: 'A', slug: 'a' }, { name: 'B', slug: 'b' }] },
      ctx,
      deps,
    )) as { videos: unknown[]; results: Array<{ status: string }> };

    expect(triggerOnDemandResearch).not.toHaveBeenCalled();
    expect(sleeps).toEqual([]);
    expect(result.videos).toEqual([]);
    expect(result.results.map((r) => r.status)).toEqual(['unavailable', 'unavailable']);
  });

  it('disallowed URL on a done row → dropped from videos[] (but status stays ready->unavailable path)', async () => {
    getVideosBySlugs.mockResolvedValueOnce([
      doneRow({ videoUrl: 'https://evil.example.com/watch?v=dQw4w9WgXcQ' }),
    ]);
    const { deps } = fakeDeps();

    const result = (await runFetchExerciseVideos(
      { exercises: [{ name: 'podciąganie', slug: 'pull-up' }] },
      ctx,
      deps,
    )) as { videos: unknown[]; results: Array<{ status: string }> };

    expect(result.videos).toEqual([]);
    // A done row whose URL fails validation has no embeddable video → reported unavailable.
    expect(result.results[0]!.status).toBe('unavailable');
  });

  it('batch with a mix shares ONE timeout window (not 15s x N)', async () => {
    // Two pending exercises that never resolve: the budget is shared, so total sleeps still
    // sum to 15000ms, not 30000ms.
    getVideosBySlugs.mockResolvedValue([
      pendingRow('a', 'A'),
      pendingRow('b', 'B'),
    ]);
    getVideoByNamePl.mockResolvedValue(null);
    const { deps, sleeps } = fakeDeps();

    const result = (await runFetchExerciseVideos(
      { exercises: [{ name: 'A', slug: 'a' }, { name: 'B', slug: 'b' }] },
      ctx,
      deps,
    )) as { videos: unknown[]; results: Array<{ status: string }> };

    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(15000);
    expect(result.results.map((r) => r.status)).toEqual(['preparing', 'preparing']);
  });

  it('dedups slugs in the batch read', async () => {
    getVideosBySlugs.mockResolvedValueOnce([doneRow()]);
    const { deps } = fakeDeps();

    await runFetchExerciseVideos(
      { exercises: [{ name: 'podciąganie', slug: 'pull-up' }, { name: 'podciąganie', slug: 'pull-up' }] },
      ctx,
      deps,
    );

    const slugsArg = getVideosBySlugs.mock.calls[0]![0] as string[];
    expect(new Set(slugsArg).size).toBe(slugsArg.length);
    expect(slugsArg).toContain('pull-up');
  });

  it('two names resolving to the same slug yield ONE video but two ready results', async () => {
    // 'pull up' and 'pull-up' both slugify to 'pull-up' → one shared done row. The tool's
    // videos[] must contain a single embed (deduped by slug); both results are 'ready'.
    getVideosBySlugs.mockResolvedValueOnce([doneRow()]);
    const { deps } = fakeDeps();

    const result = (await runFetchExerciseVideos(
      { exercises: [{ name: 'pull up' }, { name: 'pull-up' }] },
      ctx,
      deps,
    )) as { videos: unknown[]; results: Array<{ status: string }> };

    expect(result.videos).toHaveLength(1);
    expect(result.results.map((r) => r.status)).toEqual(['ready', 'ready']);
  });

  it('stops the poll early when all misses resolve (no wasted ticks)', async () => {
    getVideosBySlugs
      .mockResolvedValueOnce([pendingRow('pull-up', 'podciąganie')]) // initial
      .mockResolvedValueOnce([doneRow()]); // first poll → done
    getVideoByNamePl.mockResolvedValue(null);
    const { deps, sleeps } = fakeDeps();

    const result = (await runFetchExerciseVideos(
      { exercises: [{ name: 'podciąganie', slug: 'pull-up' }] },
      ctx,
      deps,
    )) as { results: Array<{ status: string }> };

    expect(sleeps).toEqual([1000]); // exactly one poll then resolved
    expect(result.results[0]!.status).toBe('ready');
  });

  it('clamps an out-of-range demoStartSec to 0 on read (defense vs legacy/tampered rows)', async () => {
    getVideosBySlugs.mockResolvedValueOnce([doneRow({ demoStartSec: -5 })]);
    const { deps } = fakeDeps();
    const result = (await runFetchExerciseVideos(
      { exercises: [{ name: 'podciąganie', slug: 'pull-up' }] },
      ctx,
      deps,
    )) as { videos: Array<{ startSec: number }> };
    expect(result.videos[0]!.startSec).toBe(0);
  });

  it('reports a whitespace-only name as unavailable, not a hung preparing', async () => {
    getVideosBySlugs.mockResolvedValue([]); // empty slug filtered out → no rows
    getVideoByNamePl.mockResolvedValue(null);
    const { deps } = fakeDeps();
    const result = (await runFetchExerciseVideos(
      { exercises: [{ name: ' ' }] },
      ctx,
      deps,
    )) as { videos: unknown[]; results: Array<{ status: string }> };
    expect(result.results[0]!.status).toBe('unavailable');
    expect(result.videos).toEqual([]);
  });
});
