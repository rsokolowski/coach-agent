import {
  listStalePendingVideos,
  failExhaustedPendingVideos,
  resurrectFailedVideos,
  touchPendingVideo,
  failPendingVideo,
} from '@/server/exercises/store';
import { enqueueExerciseResearch } from '@/server/jobs/enqueue';
import { log } from '@/server/log';

// The exercise_videos row (research_status='pending') is the durable queue entry; this
// sweep is what makes the pipeline survive crashes mid-research, failed Gemini calls,
// and app restarts: any pending row untouched for STALE_MS gets re-enqueued (attempts
// capped in the store query), and rows that exhausted their attempts flip to 'failed'.
const STALE_MS = 5 * 60_000;

// Resurrection knobs for failed rows (see store.resurrectFailedVideos for the why).
// FAILED_RETRY_MS: cool-off before a failed row is revived to 'pending' — long enough to
//   outlast a real Gemini outage without hammering it, short enough to self-heal within ~1h.
// MAX_RESURRECTION_AGE_MS: a row still failing this long after creation is treated as a
//   permanent condition and stops being revived — a pure cost backstop, since per-candidate
//   isolation already lets almost every revival settle to done/no_video on the first pass.
//   Generous (default 14d) so it never gates a legitimately-recoverable slug.
// Read at call-time and guarded so a stray non-numeric env value can't NaN-poison the sweep.
const envMs = (name: string, fallback: number): number => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) ? n : fallback;
};
const FAILED_RETRY_MS = () => envMs('EXERCISE_RESEARCH_FAILED_RETRY_MS', 60 * 60_000);
const MAX_RESURRECTION_AGE_MS = () =>
  envMs('EXERCISE_RESEARCH_MAX_RESURRECTION_AGE_MS', 14 * 24 * 60 * 60_000);

// Postgres FK-violation SQLSTATE. node-postgres surfaces it on the error's `code`, but
// drizzle (and other layers) may wrap the driver error, so check the `cause` chain too.
const FK_VIOLATION = '23503';

function isForeignKeyViolation(err: unknown): boolean {
  let e: unknown = err;
  for (let depth = 0; depth < 5 && e != null; depth += 1) {
    if (typeof e === 'object' && 'code' in e && (e as { code?: unknown }).code === FK_VIOLATION) {
      return true;
    }
    e = typeof e === 'object' && 'cause' in e ? (e as { cause?: unknown }).cause : undefined;
  }
  return false;
}

export async function reconcileExerciseResearch(): Promise<number> {
  const exhausted = await failExhaustedPendingVideos(STALE_MS);
  if (exhausted > 0) log.warn({ exhausted }, 'exercise research attempts exhausted');
  // Revive failed rows that have cooled off, BEFORE listing stale-pending: the revived
  // rows land at updatedAt=now so they aren't stale yet, and get picked up next sweep.
  const resurrected = await resurrectFailedVideos(FAILED_RETRY_MS(), MAX_RESURRECTION_AGE_MS());
  if (resurrected > 0) log.info({ resurrected }, 'exercise research: revived failed rows after cool-off');
  const stale = await listStalePendingVideos(STALE_MS);
  let requeued = 0;
  await Promise.all(
    stale.map(async (row) => {
      if (!row.createdBy) {
        // Unattributable (manual/migration write): no user to bill re-research to.
        // Flip to failed so the sweep doesn't warn about it forever.
        log.warn({ slug: row.slug }, 'stale pending video has no createdBy; marking failed');
        await failPendingVideo(row.slug);
        return;
      }
      try {
        // Touch only AFTER enqueue, so a failed enqueue leaves the row eligible next sweep.
        await enqueueExerciseResearch({ userId: row.createdBy, slug: row.slug });
        await touchPendingVideo(row.slug);
        requeued += 1;
      } catch (err) {
        // Only a deterministic FK violation (dangling createdBy — agent_jobs.user_id has
        // an FK to a user deleted via manual SQL) gets failed terminally: it would throw
        // here every sweep forever otherwise. Transient errors (deadlock, statement
        // timeout, dead pooled connection) on the enqueue INSERT — or on the touch after
        // a successful enqueue — must NOT flip a healthy pending row to 'failed'; we leave
        // it eligible and retry next sweep (the status guard makes a duplicate job
        // harmless if the enqueue actually succeeded before a touch failure).
        if (isForeignKeyViolation(err)) {
          log.warn({ slug: row.slug, err }, 'stale pending video re-enqueue failed; marking failed');
          await failPendingVideo(row.slug);
        } else {
          log.warn(
            { slug: row.slug, err },
            'stale pending video re-enqueue failed; will retry next sweep',
          );
        }
      }
    }),
  );
  if (requeued > 0) log.info({ requeued }, 'exercise research reconciled');
  return requeued;
}
