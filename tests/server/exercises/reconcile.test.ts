import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  listStalePendingVideos,
  failExhaustedPendingVideos,
  resurrectFailedVideos,
  touchPendingVideo,
  failPendingVideo,
  enqueueExerciseResearch,
  logInfo,
  logWarn,
} = vi.hoisted(() => ({
  listStalePendingVideos: vi.fn(),
  failExhaustedPendingVideos: vi.fn(),
  resurrectFailedVideos: vi.fn(),
  touchPendingVideo: vi.fn(),
  failPendingVideo: vi.fn(),
  enqueueExerciseResearch: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
}));

vi.mock('@/server/db/client', () => ({ db: {} }));
vi.mock('@/server/exercises/store', () => ({
  listStalePendingVideos,
  failExhaustedPendingVideos,
  resurrectFailedVideos,
  touchPendingVideo,
  failPendingVideo,
}));
vi.mock('@/server/jobs/enqueue', () => ({
  enqueueExerciseResearch,
}));
vi.mock('@/server/log', () => ({ log: { info: logInfo, warn: logWarn, error: vi.fn() } }));

import { reconcileExerciseResearch } from '@/server/exercises/reconcile';

beforeEach(() => {
  vi.clearAllMocks();
  failExhaustedPendingVideos.mockResolvedValue(0);
  resurrectFailedVideos.mockResolvedValue(0);
  listStalePendingVideos.mockResolvedValue([]);
});

describe('reconcileExerciseResearch', () => {
  it('re-enqueues one job per stale pending row, keyed by createdBy', async () => {
    listStalePendingVideos.mockResolvedValueOnce([
      { slug: 'podciaganie', createdBy: 'u1', researchAttempts: 1 },
      { slug: 'pompki', createdBy: 'u2', researchAttempts: 0 },
    ]);
    const n = await reconcileExerciseResearch();
    expect(n).toBe(2);
    expect(enqueueExerciseResearch).toHaveBeenCalledTimes(2);
    expect(enqueueExerciseResearch).toHaveBeenCalledWith({ userId: 'u1', slug: 'podciaganie' });
    expect(enqueueExerciseResearch).toHaveBeenCalledWith({ userId: 'u2', slug: 'pompki' });
    expect(logInfo).toHaveBeenCalled();
  });

  it('bumps updatedAt once per re-enqueued row, after enqueueing that row', async () => {
    // Per-row pairing: each row's touch must follow its own enqueue. Rows run
    // concurrently, so assert the per-row guarantee rather than a global sequence.
    const eventLog: { op: 'enqueue' | 'touch'; slug: string }[] = [];
    enqueueExerciseResearch.mockImplementation((arg: { slug: string }) => {
      eventLog.push({ op: 'enqueue', slug: arg.slug });
      return Promise.resolve('job-id');
    });
    touchPendingVideo.mockImplementation((slug: string) => {
      eventLog.push({ op: 'touch', slug });
      return Promise.resolve();
    });
    listStalePendingVideos.mockResolvedValueOnce([
      { slug: 'podciaganie', createdBy: 'u1', researchAttempts: 1 },
      { slug: 'pompki', createdBy: 'u2', researchAttempts: 0 },
    ]);
    await reconcileExerciseResearch();
    expect(touchPendingVideo).toHaveBeenCalledTimes(2);
    expect(touchPendingVideo).toHaveBeenCalledWith('podciaganie');
    expect(touchPendingVideo).toHaveBeenCalledWith('pompki');
    for (const slug of ['podciaganie', 'pompki']) {
      const enqIdx = eventLog.findIndex((e) => e.op === 'enqueue' && e.slug === slug);
      const touchIdx = eventLog.findIndex((e) => e.op === 'touch' && e.slug === slug);
      expect(enqIdx).toBeGreaterThanOrEqual(0);
      expect(touchIdx).toBeGreaterThan(enqIdx);
    }
  });

  it('fails rows with no createdBy: no enqueue, no touch, warn logged, marked failed', async () => {
    listStalePendingVideos.mockResolvedValueOnce([
      { slug: 'orphan', createdBy: null, researchAttempts: 0 },
      { slug: 'pompki', createdBy: 'u2', researchAttempts: 0 },
    ]);
    const n = await reconcileExerciseResearch();
    // Only the row with a createdBy is requeued.
    expect(n).toBe(1);
    expect(enqueueExerciseResearch).toHaveBeenCalledTimes(1);
    expect(enqueueExerciseResearch).toHaveBeenCalledWith({ userId: 'u2', slug: 'pompki' });
    expect(touchPendingVideo).toHaveBeenCalledTimes(1);
    expect(touchPendingVideo).toHaveBeenCalledWith('pompki');
    // The orphan is flipped to failed (not touched, not enqueued) so the sweep
    // stops warning about it forever.
    expect(failPendingVideo).toHaveBeenCalledTimes(1);
    expect(failPendingVideo).toHaveBeenCalledWith('orphan');
    expect(logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ slug: 'orphan' }),
      expect.any(String),
    );
  });

  it('marks a row failed when its enqueue hits an FK violation; siblings still requeued; no rejection', async () => {
    listStalePendingVideos.mockResolvedValueOnce([
      { slug: 'broken', createdBy: 'gone', researchAttempts: 0 },
      { slug: 'pompki', createdBy: 'u2', researchAttempts: 0 },
    ]);
    // The 'broken' row's createdBy points at a deleted user → enqueue FK violation
    // (Postgres SQLSTATE 23503 surfaced on err.code).
    enqueueExerciseResearch.mockImplementation((arg: { slug: string }) => {
      if (arg.slug === 'broken') {
        return Promise.reject(Object.assign(new Error('FK violation'), { code: '23503' }));
      }
      return Promise.resolve('job-id');
    });
    const n = await reconcileExerciseResearch();
    // Only the healthy sibling counts as requeued + touched.
    expect(n).toBe(1);
    expect(touchPendingVideo).toHaveBeenCalledTimes(1);
    expect(touchPendingVideo).toHaveBeenCalledWith('pompki');
    // The broken row is failed terminally (not touched) so it ages out.
    expect(failPendingVideo).toHaveBeenCalledTimes(1);
    expect(failPendingVideo).toHaveBeenCalledWith('broken');
    expect(logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ slug: 'broken' }),
      expect.any(String),
    );
  });

  it('detects an FK violation wrapped in err.cause (drizzle-style)', async () => {
    listStalePendingVideos.mockResolvedValueOnce([
      { slug: 'broken', createdBy: 'gone', researchAttempts: 0 },
    ]);
    enqueueExerciseResearch.mockImplementation(() =>
      Promise.reject(
        new Error('insert failed', { cause: Object.assign(new Error('fk'), { code: '23503' }) }),
      ),
    );
    const n = await reconcileExerciseResearch();
    expect(n).toBe(0);
    expect(failPendingVideo).toHaveBeenCalledTimes(1);
    expect(failPendingVideo).toHaveBeenCalledWith('broken');
  });

  it('leaves a row eligible on a transient enqueue error; siblings still requeued; no rejection', async () => {
    listStalePendingVideos.mockResolvedValueOnce([
      { slug: 'flaky', createdBy: 'u1', researchAttempts: 0 },
      { slug: 'pompki', createdBy: 'u2', researchAttempts: 0 },
    ]);
    // A transient failure (deadlock / dead pooled connection) — plain Error, no FK code.
    enqueueExerciseResearch.mockImplementation((arg: { slug: string }) => {
      if (arg.slug === 'flaky') {
        return Promise.reject(new Error('connection terminated unexpectedly'));
      }
      return Promise.resolve('job-id');
    });
    const n = await reconcileExerciseResearch();
    // Only the healthy sibling counts as requeued + touched.
    expect(n).toBe(1);
    expect(touchPendingVideo).toHaveBeenCalledTimes(1);
    expect(touchPendingVideo).toHaveBeenCalledWith('pompki');
    // The flaky row is NOT failed and NOT touched — it stays eligible for next sweep.
    expect(failPendingVideo).not.toHaveBeenCalled();
    expect(touchPendingVideo).not.toHaveBeenCalledWith('flaky');
    expect(logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ slug: 'flaky' }),
      expect.stringContaining('retry'),
    );
  });

  it('does not touch any row when nothing is stale', async () => {
    await reconcileExerciseResearch();
    expect(touchPendingVideo).not.toHaveBeenCalled();
  });

  it('does nothing when there are no stale rows', async () => {
    const n = await reconcileExerciseResearch();
    expect(n).toBe(0);
    expect(enqueueExerciseResearch).not.toHaveBeenCalled();
    expect(logInfo).not.toHaveBeenCalled();
  });

  it('logs when attempts are exhausted', async () => {
    failExhaustedPendingVideos.mockResolvedValueOnce(3);
    await reconcileExerciseResearch();
    expect(logWarn).toHaveBeenCalledWith(
      expect.objectContaining({ exhausted: 3 }),
      expect.any(String),
    );
  });

  it('resurrects cooled-off failed rows each sweep and logs the count', async () => {
    resurrectFailedVideos.mockResolvedValueOnce(2);
    await reconcileExerciseResearch();
    expect(resurrectFailedVideos).toHaveBeenCalledTimes(1);
    expect(logInfo).toHaveBeenCalledWith(
      expect.objectContaining({ resurrected: 2 }),
      expect.any(String),
    );
  });

  it('does not log resurrection when nothing was revived', async () => {
    // resurrectFailedVideos defaults to 0; with no stale rows either, logInfo stays silent.
    await reconcileExerciseResearch();
    expect(resurrectFailedVideos).toHaveBeenCalledTimes(1);
    expect(logInfo).not.toHaveBeenCalled();
  });
});
