import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { __setConfigForTests } from '@/server/config';
import { testConfig } from '../../helpers/config';

const createPendingVideos = vi.fn();
const enqueueExerciseResearch = vi.fn();
const countDistinctResearchSlugsSince = vi.fn();
const logError = vi.fn();
const logInfo = vi.fn();

// Stub only the DB-touching createPendingVideos; the trigger uses the real
// normalizeExerciseName (pure) loaded via importOriginal.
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

import { triggerExerciseResearch } from '@/server/exercises/trigger';
import type { PlannedPayload } from '@/server/agent/shapes';

function planned(...names: string[]): PlannedPayload {
  return {
    title: 'Trening',
    estimated_duration_min: 60,
    blocks: [
      {
        name: 'Blok',
        exercises: names.map((n) => ({ exercise_name: n, target: { sets: 3 } })),
      },
    ],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  __setConfigForTests(testConfig()); // research.maxDistinctPerUserDay = 5
  // Default: user well under the per-user distinct-research cap.
  countDistinctResearchSlugsSince.mockResolvedValue(0);
});

afterEach(() => {
  __setConfigForTests(null);
});

describe('triggerExerciseResearch', () => {
  it('computes slug entries across blocks and only enqueues newly-inserted slugs', async () => {
    const payload: PlannedPayload = {
      title: 'Trening',
      estimated_duration_min: 60,
      blocks: [
        {
          name: 'Blok A',
          exercises: [
            { exercise_name: 'podciąganie', target: { sets: 5 } },
            { exercise_name: 'dipy', target: { sets: 3 } },
          ],
        },
        {
          name: 'Blok B',
          // 'podciąganie' repeated across blocks — store dedups by slug.
          exercises: [{ exercise_name: 'podciąganie', target: { sets: 2 } }],
        },
      ],
    };
    // Store reports only 'podciaganie' was newly inserted ('dipy' already existed).
    createPendingVideos.mockResolvedValueOnce(['podciaganie']);

    await triggerExerciseResearch('u1', payload, 'work');

    expect(createPendingVideos).toHaveBeenCalledTimes(1);
    expect(createPendingVideos).toHaveBeenCalledWith(
      [
        { slug: 'podciaganie', namePl: 'podciąganie' },
        { slug: 'dipy', namePl: 'dipy' },
        { slug: 'podciaganie', namePl: 'podciąganie' },
      ],
      'u1',
    );
    expect(enqueueExerciseResearch).toHaveBeenCalledTimes(1);
    expect(enqueueExerciseResearch).toHaveBeenCalledWith({ userId: 'u1', slug: 'podciaganie' });
  });

  it('prefers the agent-authored slug when present', async () => {
    const payload: PlannedPayload = {
      title: 'Trening',
      estimated_duration_min: 60,
      blocks: [
        {
          name: 'Blok',
          exercises: [
            { exercise_name: 'podciąganie nachwytem', exercise_slug: 'pull-up-overhand', target: { sets: 5 } },
          ],
        },
      ],
    };
    createPendingVideos.mockResolvedValueOnce(['pull-up-overhand']);
    await triggerExerciseResearch('u1', payload, 'work');
    expect(createPendingVideos).toHaveBeenCalledWith(
      [{ slug: 'pull-up-overhand', namePl: 'podciąganie nachwytem' }],
      'u1',
    );
    expect(enqueueExerciseResearch).toHaveBeenCalledWith({ userId: 'u1', slug: 'pull-up-overhand' });
  });

  it('enqueues one job per newly-inserted slug', async () => {
    createPendingVideos.mockResolvedValueOnce(['a', 'b']);
    await triggerExerciseResearch('u1', planned('a', 'b'), 'work');
    expect(enqueueExerciseResearch).toHaveBeenCalledTimes(2);
    expect(enqueueExerciseResearch).toHaveBeenCalledWith({ userId: 'u1', slug: 'a' });
    expect(enqueueExerciseResearch).toHaveBeenCalledWith({ userId: 'u1', slug: 'b' });
  });

  it('no newly-inserted slugs → no enqueue calls', async () => {
    createPendingVideos.mockResolvedValueOnce([]);
    await triggerExerciseResearch('u1', planned('podciąganie'), 'work');
    expect(enqueueExerciseResearch).not.toHaveBeenCalled();
  });

  it.each(['rest', 'close_day'])(
    'no-ops for %s type (placeholder exercises are not researched)',
    async (type) => {
      await triggerExerciseResearch('u1', planned('placeholder'), type);
      expect(createPendingVideos).not.toHaveBeenCalled();
      expect(enqueueExerciseResearch).not.toHaveBeenCalled();
    },
  );

  it('logs the count of exercises missing an agent-authored slug', async () => {
    createPendingVideos.mockResolvedValueOnce([]);
    // planned() builds exercises with no exercise_slug → both are slugless.
    await triggerExerciseResearch('u1', planned('a', 'b'), 'work');
    expect(logInfo).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1', slugless: 2 }),
      expect.any(String),
    );
  });

  it('does not log slugless drift when every exercise carries a slug', async () => {
    const payload: PlannedPayload = {
      title: 'Trening',
      estimated_duration_min: 60,
      blocks: [
        {
          name: 'Blok',
          exercises: [
            { exercise_name: 'podciąganie', exercise_slug: 'pull-up', target: { sets: 5 } },
          ],
        },
      ],
    };
    createPendingVideos.mockResolvedValueOnce(['pull-up']);
    await triggerExerciseResearch('u1', payload, 'work');
    expect(logInfo).not.toHaveBeenCalled();
  });

  it('does not enqueue a newly-inserted slug when the user is at the per-user daily cap', async () => {
    // RESEARCH_MAX_DISTINCT_PER_USER_DAY defaults to 5; user already at the cap.
    countDistinctResearchSlugsSince.mockResolvedValueOnce(5);
    createPendingVideos.mockResolvedValueOnce(['fresh-slug']);

    await triggerExerciseResearch('u1', planned('fresh exercise'), 'work');

    // The pending row is still created (reconciler heals it later) but no job is enqueued.
    expect(createPendingVideos).toHaveBeenCalledTimes(1);
    expect(enqueueExerciseResearch).not.toHaveBeenCalled();
    expect(logInfo).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1', used: 5 }),
      expect.any(String),
    );
  });

  it('enqueues normally when the user is below the per-user daily cap', async () => {
    countDistinctResearchSlugsSince.mockResolvedValueOnce(4);
    createPendingVideos.mockResolvedValueOnce(['fresh-slug']);
    await triggerExerciseResearch('u1', planned('fresh exercise'), 'work');
    expect(enqueueExerciseResearch).toHaveBeenCalledTimes(1);
    expect(enqueueExerciseResearch).toHaveBeenCalledWith({ userId: 'u1', slug: 'fresh-slug' });
  });

  it('createPendingVideos throwing does not propagate; log.error is called', async () => {
    createPendingVideos.mockRejectedValueOnce(new Error('db down'));
    await expect(triggerExerciseResearch('u1', planned('x'), 'work')).resolves.toBeUndefined();
    expect(enqueueExerciseResearch).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalled();
  });

  it('enqueueExerciseResearch throwing does not propagate; log.error is called', async () => {
    createPendingVideos.mockResolvedValueOnce(['x']);
    enqueueExerciseResearch.mockRejectedValueOnce(new Error('queue down'));
    await expect(triggerExerciseResearch('u1', planned('x'), 'work')).resolves.toBeUndefined();
    expect(logError).toHaveBeenCalled();
  });
});
