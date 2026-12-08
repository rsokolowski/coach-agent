import { describe, it, expect, vi, beforeEach } from 'vitest';

const createPendingVideos = vi.fn();
const enqueueExerciseResearch = vi.fn();
const countDistinctResearchSlugsSince = vi.fn();
const logError = vi.fn();
const logInfo = vi.fn();

vi.mock('@/server/db/client', () => ({ db: {} }));
vi.mock('@/server/db/queries', () => ({
  countDistinctResearchSlugsSince: (...a: unknown[]) => countDistinctResearchSlugsSince(...a),
}));
vi.mock('@/server/exercises/store', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createPendingVideos: (...a: unknown[]) => createPendingVideos(...a),
}));
vi.mock('@/server/jobs/enqueue', () => ({
  enqueueExerciseResearch: (...a: unknown[]) => enqueueExerciseResearch(...a),
}));
vi.mock('@/server/log', () => ({
  log: { info: (...a: unknown[]) => logInfo(...a), warn: vi.fn(), error: (...a: unknown[]) => logError(...a) },
}));

import { triggerOnDemandResearch } from '@/server/exercises/trigger';

beforeEach(() => {
  vi.clearAllMocks();
  countDistinctResearchSlugsSince.mockResolvedValue(0);
});

describe('triggerOnDemandResearch', () => {
  it('inserts pending rows and enqueues only newly-inserted slugs', async () => {
    // The store reports only 'pull-up' was newly inserted ('dips' already existed,
    // possibly mid-research). enqueue only the freshly-created one.
    createPendingVideos.mockResolvedValueOnce(['pull-up']);

    await triggerOnDemandResearch('u1', [
      { slug: 'pull-up', namePl: 'podciąganie' },
      { slug: 'dips', namePl: 'dipy' },
    ]);

    expect(createPendingVideos).toHaveBeenCalledTimes(1);
    expect(createPendingVideos).toHaveBeenCalledWith(
      [
        { slug: 'pull-up', namePl: 'podciąganie' },
        { slug: 'dips', namePl: 'dipy' },
      ],
      'u1',
    );
    expect(enqueueExerciseResearch).toHaveBeenCalledTimes(1);
    expect(enqueueExerciseResearch).toHaveBeenCalledWith({ userId: 'u1', slug: 'pull-up' });
  });

  it('enqueues one job per newly-inserted slug', async () => {
    createPendingVideos.mockResolvedValueOnce(['a', 'b']);
    await triggerOnDemandResearch('u1', [
      { slug: 'a', namePl: 'A' },
      { slug: 'b', namePl: 'B' },
    ]);
    expect(enqueueExerciseResearch).toHaveBeenCalledTimes(2);
    expect(enqueueExerciseResearch).toHaveBeenCalledWith({ userId: 'u1', slug: 'a' });
    expect(enqueueExerciseResearch).toHaveBeenCalledWith({ userId: 'u1', slug: 'b' });
  });

  it('no newly-inserted slugs → no enqueue calls', async () => {
    createPendingVideos.mockResolvedValueOnce([]);
    await triggerOnDemandResearch('u1', [{ slug: 'a', namePl: 'A' }]);
    expect(enqueueExerciseResearch).not.toHaveBeenCalled();
  });

  it('skips entries with an empty slug or empty namePl before reaching the store', async () => {
    createPendingVideos.mockResolvedValueOnce([]);
    await triggerOnDemandResearch('u1', [
      { slug: '', namePl: 'A' },
      { slug: 'b', namePl: '' },
      { slug: 'c', namePl: 'C' },
    ]);
    expect(createPendingVideos).toHaveBeenCalledWith([{ slug: 'c', namePl: 'C' }], 'u1');
  });

  it('does not enqueue when the user is at the per-user daily cap', async () => {
    countDistinctResearchSlugsSince.mockResolvedValueOnce(5);
    createPendingVideos.mockResolvedValueOnce(['pull-up']);
    await triggerOnDemandResearch('u1', [{ slug: 'pull-up', namePl: 'podciąganie' }]);
    expect(createPendingVideos).toHaveBeenCalledTimes(1);
    expect(enqueueExerciseResearch).not.toHaveBeenCalled();
  });

  it('empty input → no store/enqueue calls, does not throw', async () => {
    await expect(triggerOnDemandResearch('u1', [])).resolves.toBeUndefined();
    expect(createPendingVideos).not.toHaveBeenCalled();
    expect(enqueueExerciseResearch).not.toHaveBeenCalled();
  });

  it('createPendingVideos throwing does not propagate; log.error is called', async () => {
    createPendingVideos.mockRejectedValueOnce(new Error('db down'));
    await expect(
      triggerOnDemandResearch('u1', [{ slug: 'x', namePl: 'X' }]),
    ).resolves.toBeUndefined();
    expect(enqueueExerciseResearch).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalled();
  });

  it('enqueueExerciseResearch throwing does not propagate; log.error is called', async () => {
    createPendingVideos.mockResolvedValueOnce(['x']);
    enqueueExerciseResearch.mockRejectedValueOnce(new Error('queue down'));
    await expect(
      triggerOnDemandResearch('u1', [{ slug: 'x', namePl: 'X' }]),
    ).resolves.toBeUndefined();
    expect(logError).toHaveBeenCalled();
  });
});
