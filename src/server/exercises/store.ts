import { and, desc, eq, gt, gte, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { exerciseVideos, users } from '@/server/db/schema';
import { isAllowedVideoUrl } from '@/server/video/validate';

export function normalizeExerciseName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLocaleLowerCase('pl-PL');
}

export type ExerciseVideo = {
  url: string;
  title: string;
  author: string;
  demoStartSec: number;
};

// Last line of defense before a video lands in the DB — the pipeline already
// enforces these, but the write path re-checks so no future caller can slip
// an off-platform URL or a bogus timestamp through. 28800s = 8h, YouTube's max.
export function sanitizeVideo(v: ExerciseVideo): ExerciseVideo | null {
  if (!isAllowedVideoUrl(v.url)) return null;
  const demoStartSec =
    Number.isInteger(v.demoStartSec) && v.demoStartSec >= 0 && v.demoStartSec < 28800
      ? v.demoStartSec
      : 0;
  return {
    url: v.url,
    title: v.title.slice(0, 500),
    author: v.author.slice(0, 500),
    demoStartSec,
  };
}

// ---- Global slug-keyed video store ----

const MAX_RESEARCH_ATTEMPTS = 3;

export type ExerciseVideoRow = typeof exerciseVideos.$inferSelect;

export async function getVideosBySlugs(slugs: string[]): Promise<ExerciseVideoRow[]> {
  const unique = [...new Set(slugs)].filter((s) => s.length > 0);
  if (unique.length === 0) return [];
  return db.select().from(exerciseVideos).where(inArray(exerciseVideos.slug, unique));
}

export async function getVideoBySlug(slug: string): Promise<ExerciseVideoRow | null> {
  if (!slug) return null;
  const rows = await db.select().from(exerciseVideos).where(eq(exerciseVideos.slug, slug)).limit(1);
  return rows[0] ?? null;
}

// Fallback for name-only lookups: rows researched under an agent-authored English
// slug are unreachable via slugify(name), but namePl preserves the Polish name.
// namePl is not unique — slug-divergence (see trigger.ts's slugless-drift log) can
// leave several rows with the same namePl. Rank a row that actually has a video above
// 'pending'/'no_video'/'failed' siblings so a recently-touched dead row can't shadow a
// 'done' one; break ties by recency.
export async function getVideoByNamePl(namePl: string): Promise<ExerciseVideoRow | null> {
  if (!namePl) return null;
  const rows = await db
    .select()
    .from(exerciseVideos)
    .where(eq(exerciseVideos.namePl, namePl))
    .orderBy(
      sql`case when ${exerciseVideos.researchStatus} = 'done' and ${exerciseVideos.videoUrl} is not null then 0 else 1 end`,
      desc(exerciseVideos.updatedAt),
    )
    .limit(1);
  return rows[0] ?? null;
}

// Insert pending rows for slugs that don't exist yet; returns the slugs actually
// inserted (conflicts skipped — an existing row means the research cost was
// already paid, possibly by another user: the cache hit this design exists for).
export async function createPendingVideos(
  entries: Array<{ slug: string; namePl: string }>,
  createdBy: string,
): Promise<string[]> {
  const bySlug = new Map<string, string>();
  for (const e of entries) {
    if (e.slug.length === 0) continue;
    // namePl is first-author-wins: a whitespace-only exercise_name paired with an
    // authored slug would otherwise create a global row whose YouTube-search input is
    // '', permanently poisoning the shared row.
    if (e.namePl.length === 0) continue;
    if (!bySlug.has(e.slug)) bySlug.set(e.slug, e.namePl);
  }
  if (bySlug.size === 0) return [];
  const inserted = await db
    .insert(exerciseVideos)
    .values([...bySlug].map(([slug, namePl]) => ({ slug, namePl, createdBy })))
    .onConflictDoNothing()
    .returning({ slug: exerciseVideos.slug });
  return inserted.map((r) => r.slug);
}

// Bumped at re-enqueue time so the reconciler offers a slug at most once per stale
// window even when the enqueued job sits unclaimed for a while.
export async function touchPendingVideo(slug: string): Promise<void> {
  await db.update(exerciseVideos).set({ updatedAt: new Date() }).where(eq(exerciseVideos.slug, slug));
}

// Terminal state for unattributable rows: no createdBy means no user to bill the
// re-research LLM calls to (only possible via manual/migration writes — createdBy
// is always set by createPendingVideos and is deliberately not an FK).
export async function failPendingVideo(slug: string): Promise<void> {
  await db
    .update(exerciseVideos)
    .set({ researchStatus: 'failed', updatedAt: new Date() })
    .where(and(eq(exerciseVideos.slug, slug), eq(exerciseVideos.researchStatus, 'pending')));
}

// Atomic gate: bumps attempts only while the row is still pending, so a job that
// arrives after the row resolved can't re-research it (which would downgrade
// done→no_video). It does NOT exclude an in-flight
// peer — the row stays 'pending' during research; in-flight exclusion relies on
// the single-process runner and the updatedAt staleness window.
export async function markVideoResearchStarted(slug: string): Promise<boolean> {
  const rows = await db
    .update(exerciseVideos)
    .set({ researchAttempts: sql`${exerciseVideos.researchAttempts} + 1`, updatedAt: new Date() })
    .where(and(eq(exerciseVideos.slug, slug), eq(exerciseVideos.researchStatus, 'pending')))
    .returning({ slug: exerciseVideos.slug });
  return rows.length > 0;
}

export async function markVideoResearched(args: {
  slug: string;
  video: ExerciseVideo | null;
  descriptionPl?: string;
}): Promise<void> {
  const video = args.video ? sanitizeVideo(args.video) : null;
  await db
    .update(exerciseVideos)
    .set({
      researchStatus: video ? 'done' : 'no_video',
      videoUrl: video?.url ?? null,
      videoTitle: video?.title ?? null,
      videoAuthor: video?.author ?? null,
      demoStartSec: video?.demoStartSec ?? 0,
      // Only touch descriptionPl when supplied — a re-research without one must
      // not clobber an existing description to null. Descriptions, when they
      // exist, are movement-generic: this row is shared across all users.
      ...(args.descriptionPl !== undefined ? { descriptionPl: args.descriptionPl } : {}),
      updatedAt: new Date(),
    })
    // Gate on 'pending': the atomic claim (markVideoResearchStarted) doesn't transition
    // status, so a slow duplicate researcher (a second app instance) reaching this write
    // after the row already resolved must not clobber the winner — the resolved row stays
    // intact.
    .where(and(eq(exerciseVideos.slug, args.slug), eq(exerciseVideos.researchStatus, 'pending')));
}

// Reconciler query: pending slugs whose last update is older than maxAgeMs and that
// still have attempts left. The runner re-enqueues these. updatedAt bumps on attempt
// start (so an in-flight job won't be double-enqueued) AND at re-enqueue time via
// touchPendingVideo (so a job that sits unclaimed for a while still won't be
// double-enqueued within the window).
export async function listStalePendingVideos(
  maxAgeMs: number,
): Promise<Array<{ slug: string; createdBy: string | null; researchAttempts: number }>> {
  const cutoff = new Date(Date.now() - maxAgeMs);
  return db
    .select({
      slug: exerciseVideos.slug,
      createdBy: exerciseVideos.createdBy,
      researchAttempts: exerciseVideos.researchAttempts,
    })
    .from(exerciseVideos)
    .where(
      and(
        eq(exerciseVideos.researchStatus, 'pending'),
        lt(exerciseVideos.updatedAt, cutoff),
        lt(exerciseVideos.researchAttempts, MAX_RESEARCH_ATTEMPTS),
      ),
    );
}

export async function failExhaustedPendingVideos(maxAgeMs: number): Promise<number> {
  const cutoff = new Date(Date.now() - maxAgeMs);
  const rows = await db
    .update(exerciseVideos)
    .set({ researchStatus: 'failed', updatedAt: new Date() })
    .where(
      and(
        eq(exerciseVideos.researchStatus, 'pending'),
        lt(exerciseVideos.updatedAt, cutoff),
        gte(exerciseVideos.researchAttempts, MAX_RESEARCH_ATTEMPTS),
      ),
    )
    .returning({ id: exerciseVideos.id });
  return rows.length;
}

// Self-heal failed rows. 'failed' never means "looked and found nothing" (that's
// 'no_video') — it means a run couldn't reach a verdict: transient errors / outages, or a
// candidate set that was entirely un-watchable. Such rows are worth retrying once the
// condition clears, so flip those untouched for coolOffMs back to 'pending' (fresh attempt
// budget); the normal stale-pending sweep then re-enqueues them.
//
// Three bounds keep a genuinely unrecoverable slug from looping on the user's dime forever:
//   - the creator must still EXIST. createdBy is not FK'd, so deleting an account leaves it
//     dangling; reviving such a row just FK-fails on enqueue (agent_jobs.user_id → user) and
//     the reconciler re-fails it, churning every cool-off with no chance of success. (This
//     subsumes the old createdBy-not-null check — a NULL never matches user.id — but the
//     explicit isNotNull is kept as a cheap pre-filter.)
//   - the row must still be within maxAgeFromCreationMs of its creation — a slug that has
//     been failing for that long is a permanent condition, not a transient blip, so it
//     stays 'failed' (terminal; a human can re-trigger). The cool-off bounds the retry RATE
//     within that window; this age cap bounds the TOTAL.
export async function resurrectFailedVideos(
  coolOffMs: number,
  maxAgeFromCreationMs: number,
): Promise<number> {
  const now = Date.now();
  const cooledOffBefore = new Date(now - coolOffMs);
  const createdAfter = new Date(now - maxAgeFromCreationMs);
  const rows = await db
    .update(exerciseVideos)
    .set({ researchStatus: 'pending', researchAttempts: 0, updatedAt: new Date() })
    .where(
      and(
        eq(exerciseVideos.researchStatus, 'failed'),
        lt(exerciseVideos.updatedAt, cooledOffBefore),
        gt(exerciseVideos.createdAt, createdAfter),
        isNotNull(exerciseVideos.createdBy),
        sql`exists (select 1 from ${users} where ${users.id} = ${exerciseVideos.createdBy})`,
      ),
    )
    .returning({ id: exerciseVideos.id });
  return rows.length;
}
