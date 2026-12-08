import { describe, it, expect, vi, beforeEach } from 'vitest';

const { getVideosBySlugsMock } = vi.hoisted(() => ({ getVideosBySlugsMock: vi.fn() }));
vi.mock('@/server/exercises/store', () => ({ getVideosBySlugs: getVideosBySlugsMock }));
vi.mock('@/server/exercises/slug', () => ({
  effectiveSlug: (slug: string | undefined, name: string) => slug ?? `slug-${name}`,
}));

import { resolveExerciseVideos } from '@/server/exercises/resolve';
import type { PlannedPayload } from '@/server/agent/shapes';

function planned(...names: string[]): PlannedPayload {
  return {
    title: 'Trening',
    blocks: [{ name: 'Główna', exercises: names.map((n) => ({ exercise_name: n, target: {}, notes: '' })) }],
  } as unknown as PlannedPayload;
}

function videoRow(slug: string, over: Record<string, unknown> = {}) {
  return {
    id: `id-${slug}`,
    slug,
    videoUrl: `https://youtu.be/${slug}`,
    demoStartSec: 7,
    researchStatus: 'done',
    ...over,
  };
}

describe('resolveExerciseVideos', () => {
  beforeEach(() => getVideosBySlugsMock.mockReset());

  it('maps a resolved video to its raw exercise name', async () => {
    getVideosBySlugsMock.mockResolvedValue([videoRow('slug-Pompki')]);
    const videos = await resolveExerciseVideos([planned('Pompki')]);
    expect(videos).toEqual({
      Pompki: { id: 'id-slug-Pompki', url: 'https://youtu.be/slug-Pompki', videoId: 'slug-Pompki', demoStartSec: 7 },
    });
  });

  it('drops a done row whose url has no parseable video id', async () => {
    getVideosBySlugsMock.mockResolvedValue([videoRow('slug-X', { videoUrl: 'https://www.youtube.com/watch?v=x' })]);
    const videos = await resolveExerciseVideos([planned('X')]);
    expect(videos).toEqual({});
  });

  it('excludes videos that are not done or have no url', async () => {
    getVideosBySlugsMock.mockResolvedValue([
      videoRow('slug-Plank', { researchStatus: 'pending' }),
      videoRow('slug-Bieg', { videoUrl: null }),
    ]);
    const videos = await resolveExerciseVideos([planned('Plank', 'Bieg')]);
    expect(videos).toEqual({});
  });

  it('keeps the first resolution when a name repeats', async () => {
    getVideosBySlugsMock.mockResolvedValue([videoRow('slug-Pompki', { id: 'first' })]);
    const videos = await resolveExerciseVideos([planned('Pompki'), planned('Pompki')]);
    expect(videos.Pompki?.id).toBe('first');
  });
});
