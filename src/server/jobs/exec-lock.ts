import { pool } from '@/server/db/client';
import { log } from '@/server/log';

// A held per-user session-scoped advisory lock. `release()` is best-effort and must
// never throw — a dropped connection has already auto-released the lock server-side;
// we still always return the connection to the pool.
export type ExecLock = {
  release(): Promise<void>;
};

// Acquire a session-scoped `pg_advisory_lock(hashtext(user_id))` on a DEDICATED pool
// connection that stays checked out for the lock's lifetime. Returns a handle when the
// lock is granted, or null when another holder has it (caller must not run the job).
//
// PER-USER EXCLUSION INVARIANT (the keystone of bounded cross-user concurrency):
// this key MUST be byte-identical to `claimNextJob`'s `pg_try_advisory_xact_lock(hashtext(j.user_id))`.
// Postgres advisory SESSION locks and TRANSACTION locks share one lock space keyed by the same
// bigint, so while THIS session lock is held for a user, that user's next `claimNextJob`
// try-xact-lock FAILS → the claimer's WHERE skips the row and moves to another user's job. That
// is how the runner runs up to JOB_CONCURRENCY jobs across DIFFERENT users while keeping the SAME
// user strictly serial — WITHOUT this side holding the session lock, two of that user's jobs
// could be claimed and run at once. If you change the key on one side, change BOTH.
//
// A null return (contention) is therefore: single-process, effectively unreachable — the runner's
// claim loop is the only claimer (non-reentrant) and awaits each claim's acquire before the next
// claim, so a locked user is already skipped at claim time; multi-worker, reachable in the window
// between one worker's claim committing (releasing its xact lock) and its exec-lock acquire taking
// the session lock, where another worker claims the same user's next job. The caller treats null
// as a benign requeue-and-retry (runner.ts acquireOrRequeue).
export async function acquireUserExecLock(userId: string): Promise<ExecLock | null> {
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ ok: boolean }>(
      'select pg_try_advisory_lock(hashtext($1::text)) as ok',
      [userId],
    );
    if (rows[0]?.ok === true) {
      return {
        async release() {
          try {
            await client.query('select pg_advisory_unlock(hashtext($1::text))', [userId]);
          } catch (err) {
            // A dropped/broken connection already auto-released the lock server-side.
            // Releasing must never throw, so we only log and proceed to return the conn.
            log.warn({ err, userId }, 'exec-lock unlock query failed (lock already released?)');
          } finally {
            client.release();
          }
        },
      };
    }
    // Lock contended: someone else holds it. Return the connection immediately.
    client.release();
    return null;
  } catch (err) {
    // Acquisition itself failed (e.g. query error before we knew the outcome). Return the
    // connection and surface the error; the caller treats a throw as "could not run".
    client.release();
    throw err;
  }
}
