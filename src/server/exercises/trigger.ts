import { createPendingVideos, normalizeExerciseName } from '@/server/exercises/store';
import { effectiveSlug } from '@/server/exercises/slug';
import { enqueueExerciseResearch } from '@/server/jobs/enqueue';
import { countDistinctResearchSlugsSince } from '@/server/db/queries';
import { log } from '@/server/log';
import { getConfig } from '@/server/config';
import type { PlannedPayload } from '@/server/agent/shapes';

// Deterministic hook on plan mutations: every exercise entering the plan gets a
// pending exercise_videos row (the durable research-queue entry) + an immediate job
// for the newly created ones. Failures here must never fail the plan write — research
// is best-effort and the reconciler heals missed enqueues.
// Plan-item types that carry no real exercises to research. The planned schema
// forces ≥1 placeholder exercise even on these, so gate them out explicitly.
const NON_EXERCISE_TYPES = new Set(['rest', 'close_day']);

// Per-user fairness cap: one user mustn't drain the shared YouTube Data API quota
// (~10k units/day, ~300 per novel exercise) by enqueuing unbounded novel research.
// Read at call time so config changes aren't pinned to a stale policy; 0 disables.
const RESEARCH_MAX = () => getConfig().research.maxDistinctPerUserDay;

// Shared by both enqueue paths: before enqueuing, skip if the user already hit the
// rolling-24h distinct-research cap. The pending exercise_videos row stays put, so the
// reconciler (or a later global cache reuse) heals it once the window frees up.
async function enqueueGuarded(userId: string, slugs: string[]): Promise<void> {
  if (slugs.length === 0) return;
  const max = RESEARCH_MAX();
  if (max > 0) {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const used = await countDistinctResearchSlugsSince(userId, since);
    if (used >= max) {
      log.info({ userId, used }, 'per-user research cap reached; deferring enqueue');
      return;
    }
  }
  await Promise.all(slugs.map((slug) => enqueueExerciseResearch({ userId, slug })));
}

export async function triggerExerciseResearch(
  userId: string,
  planned: PlannedPayload,
  itemType: string,
): Promise<void> {
  if (NON_EXERCISE_TYPES.has(itemType)) return;
  try {
    const entries = planned.blocks.flatMap((b) =>
      b.exercises.map((e) => ({
        slug: effectiveSlug(e.exercise_slug, e.exercise_name),
        namePl: normalizeExerciseName(e.exercise_name),
      })),
    );
    // Detects prompt-compliance drift: fallback slugs re-fragment the global cache into
    // per-phrasing duplicates, re-paying research the shared index was meant to avoid.
    const slugless = planned.blocks
      .flatMap((b) => b.exercises)
      .filter((e) => !e.exercise_slug?.trim()).length;
    if (slugless > 0) log.info({ userId, slugless }, 'plan exercises missing agent-authored exercise_slug');
    const inserted = await createPendingVideos(entries, userId);
    await enqueueGuarded(userId, inserted);
  } catch (err) {
    log.error({ err, userId }, 'exercise research trigger failed');
  }
}

// Sibling of triggerExerciseResearch for the fetch_exercise_videos tool: ensure pending
// rows + enqueued jobs exist for exercises the user named on demand (never planned).
// createPendingVideos inserts only missing slugs (conflicts skipped) and reports which it
// inserted; we enqueue only those — a slug already pending already has a worker, and a
// duplicate enqueue is a harmless no-op skip at the atomic claim. Best-effort: a failure
// must never throw into the tool's hot path (the user still gets 'preparing'/text).
export async function triggerOnDemandResearch(
  userId: string,
  exercises: Array<{ slug: string; namePl: string }>,
): Promise<void> {
  const entries = exercises.filter((e) => e.slug.length > 0 && e.namePl.length > 0);
  if (entries.length === 0) return;
  try {
    const inserted = await createPendingVideos(entries, userId);
    await enqueueGuarded(userId, inserted);
  } catch (err) {
    log.error({ err, userId }, 'on-demand exercise research trigger failed');
  }
}
