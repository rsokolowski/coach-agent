import { getVideosBySlugs } from './store';
import { effectiveSlug } from './slug';
import { youtubeVideoId } from '@/server/video/validate';
import type { PlannedPayload } from '@/server/agent/shapes';

// Structurally matches the UI's ExerciseVideoInfo; kept in server-land so the resolver
// doesn't import from src/ui.
export type ResolvedExerciseVideo = {
  id: string;
  url: string;
  videoId: string;
  demoStartSec: number;
};

// Resolve technique videos via the GLOBAL slug index, returning a record keyed by RAW
// exercise_name so the UI does a dumb lookup. If the same raw name appears twice with
// different slugs that both resolve, first-resolved wins (accepted at n=1). Shared by
// /today and /plan.
export async function resolveExerciseVideos(
  planned: PlannedPayload[],
): Promise<Record<string, ResolvedExerciseVideo>> {
  const refs = planned.flatMap((p) =>
    p.blocks.flatMap((b) =>
      b.exercises.map((e) => ({
        name: e.exercise_name,
        slug: effectiveSlug(e.exercise_slug, e.exercise_name),
      })),
    ),
  );
  const videoRows = await getVideosBySlugs(refs.map((r) => r.slug));
  const bySlug = new Map(videoRows.map((r) => [r.slug, r]));
  const videos: Record<string, ResolvedExerciseVideo> = {};
  for (const ref of refs) {
    if (Object.hasOwn(videos, ref.name)) continue;
    const row = bySlug.get(ref.slug);
    if (row && row.researchStatus === 'done' && row.videoUrl) {
      const videoId = youtubeVideoId(row.videoUrl);
      if (!videoId) continue;
      videos[ref.name] = {
        id: row.id,
        url: row.videoUrl,
        videoId,
        demoStartSec: row.demoStartSec,
      };
    }
  }
  return videos;
}
