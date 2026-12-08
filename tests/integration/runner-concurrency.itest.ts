/**
 * Task 9 — REAL-Postgres integration test for bounded cross-user runner concurrency.
 *
 * The runner runs up to JOB_CONCURRENCY jobs across DIFFERENT users while keeping the SAME user
 * strictly serial. The mechanism is a shared advisory-lock KEY: `claimNextJob` takes
 * `pg_try_advisory_xact_lock(hashtext(user_id))` and a running job holds a SESSION-scoped
 * `pg_advisory_lock(hashtext(user_id))` (exec-lock.ts) on the IDENTICAL key. Postgres session and
 * xact advisory locks share one lock space, so while a user's session exec lock is held, that
 * user's next `claimNextJob` try-xact-lock FAILS and the claimer skips to another user's job.
 *
 * This proves that exclusion against real Postgres by reading back which rows get claimed — the
 * exact behavior unit mocks (which don't model advisory locks) cannot cover. The container URI is
 * set as DATABASE_URL by tests/integration/global-setup.ts before @/server/db/client loads.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, pool } from '@/server/db/client';
import { claimNextJob, enqueueJob } from '@/server/db/queries';
import { acquireUserExecLock } from '@/server/jobs/exec-lock';

async function createUser(): Promise<string> {
  const id = crypto.randomUUID();
  await db.execute(sql`INSERT INTO "user" (id, email) VALUES (${id}, ${`itest-${id}@example.test`})`);
  return id;
}

beforeEach(async () => {
  await db.execute(sql`TRUNCATE agent_jobs, agent_job_events RESTART IDENTITY CASCADE`);
});

describe('per-user exclusion — a held exec lock makes the user unclaimable (real PG)', () => {
  it('SAME user: a 2nd job is NOT claimable while the 1st holds the exec lock; it is once released', async () => {
    const user = await createUser();
    // Two serialized jobs for ONE user (close_day avoids the one-active-chat unique index).
    const first = await enqueueJob({ userId: user, type: 'close_day', payload: { date: '2026-06-01' } });
    const second = await enqueueJob({ userId: user, type: 'close_day', payload: { date: '2026-06-02' } });

    // Slot A "runs" the first job: claim it, then hold the session exec lock for its lifetime.
    const claimedA = await claimNextJob();
    expect(claimedA?.id).toBe(first);
    const lockA = await acquireUserExecLock(user);
    expect(lockA).not.toBeNull();

    // Slot B tries to claim: the user's session exec lock is held, so claimNextJob's
    // try-xact-lock on the same key fails → the second job is SKIPPED (nothing claimable).
    // THIS is the same-user-serial guarantee: two of a user's jobs never run concurrently.
    const claimedB = await claimNextJob();
    expect(claimedB).toBeNull();

    // Release the exec lock (the first job finished) → the second becomes claimable.
    await lockA!.release();
    const claimedB2 = await claimNextJob();
    expect(claimedB2?.id).toBe(second);
  });

  it('DIFFERENT users: while user A is exec-locked, user B is still claimable (concurrency)', async () => {
    const userA = await createUser();
    const userB = await createUser();
    const jobA = await enqueueJob({ userId: userA, type: 'close_day', payload: { date: '2026-06-01' } });
    const jobB = await enqueueJob({ userId: userB, type: 'close_day', payload: { date: '2026-06-01' } });

    // Slot A "runs" user A's job and holds A's exec lock.
    const claimedA = await claimNextJob();
    expect(claimedA?.id).toBe(jobA);
    const lockA = await acquireUserExecLock(userA);
    expect(lockA).not.toBeNull();

    // Slot B claims: user A is skipped (locked), but user B is free → B's job is claimed.
    // A and B are now BOTH "running" — the cross-user concurrency the pool exists to enable.
    const claimedB = await claimNextJob();
    expect(claimedB?.id).toBe(jobB);
    const lockB = await acquireUserExecLock(userB);
    expect(lockB).not.toBeNull(); // both users' exec locks held simultaneously

    await lockA!.release();
    await lockB!.release();
  });

  it('two different users both claimed in succession each hold their exec lock at once', async () => {
    // No locks pre-held: prove two successive claims pick different users (the claim xact lock
    // releases at commit, so the 2nd claim is free to take the other user), and both can then be
    // exec-locked at the same time — i.e. genuinely concurrent. User A also has a SECOND pending
    // job queued, so the null 3rd claim below is lock-based skipping, not an empty queue.
    const userA = await createUser();
    const userB = await createUser();
    const jobA1 = await enqueueJob({ userId: userA, type: 'close_day', payload: { date: '2026-06-01' } });
    await enqueueJob({ userId: userB, type: 'close_day', payload: { date: '2026-06-01' } });
    const jobA2 = await enqueueJob({ userId: userA, type: 'close_day', payload: { date: '2026-06-02' } });

    const c1 = await claimNextJob();
    expect(c1?.id).toBe(jobA1); // oldest-first
    const lock1 = await acquireUserExecLock(c1!.userId);
    expect(lock1).not.toBeNull();

    const c2 = await claimNextJob();
    expect(c2).not.toBeNull();
    expect(c2!.userId).toBe(userB); // A's 2nd job is skipped (A exec-locked); B claimed instead
    const lock2 = await acquireUserExecLock(c2!.userId);
    expect(lock2).not.toBeNull(); // both held → concurrent

    // A 3rd claim finds nothing DESPITE jobA2 sitting pending: its user is exec-locked, so the
    // claim's try-xact-lock on the shared key fails and the row is skipped. Lock-based skipping,
    // not an empty queue.
    expect(await claimNextJob()).toBeNull();

    // Release A's lock → jobA2 becomes claimable (B stays locked; only A's queue was gated on A).
    await lock1!.release();
    const c3 = await claimNextJob();
    expect(c3?.id).toBe(jobA2);
    await lock2!.release();
  });
});

// Keep the pool open for the shared forked worker (mirrors the other itest files).
void pool;
