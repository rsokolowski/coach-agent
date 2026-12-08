/**
 * Task G1 — REAL-Postgres recovery / exactly-once integration test.
 *
 * The recovery / attempt-guard / zombie-defense / upsert path is otherwise only
 * unit-mocked (the tests in tests/server/db/job-*.test.ts compile the SQL through the
 * drizzle dialect and inspect the STRING — they never RUN it). That is the exact gap
 * class that hid F3's `targetWhere` bug, which only real Postgres caught. This suite
 * runs the EXACT query functions against a real postgres:16-alpine (globalSetup) and
 * asserts BEHAVIOR by reading back row state — never SQL strings.
 *
 * The container URI is set as DATABASE_URL by tests/integration/global-setup.ts before
 * @/server/db/client loads, so `db`/`pool` below are the REAL pooled client.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { chatMessages } from '@/server/db/schema';
import {
  appendJobEvent,
  claimNextJob,
  enqueueChatTurnWithUserMessage,
  enqueueJob,
  findRecentChatTurnByRequestId,
  listJobEvents,
  markJobDone,
  markJobFailed,
  recoverStuckJobs,
  recoverStuckPending,
  upsertAssistantTurnMessage,
} from '@/server/db/queries';
import { pendingMaxMs, RECOVERY_STALE_MS } from '@/server/jobs/constants';

// A real `user` row to satisfy the FKs on agent_jobs.user_id / chat_messages.user_id.
async function createUser(): Promise<string> {
  const id = crypto.randomUUID();
  await db.execute(
    sql`INSERT INTO "user" (id, email) VALUES (${id}, ${`itest-${id}@example.test`})`,
  );
  return id;
}

// Read a single agent_jobs row's mutable state straight from the DB (no query helper, so
// the assertion is independent of the code under test).
// db.execute returns raw node-pg rows — timestamps come back as ISO STRINGS (not Date),
// which is fine: we only compare them for equality/null-ness, not arithmetic.
async function readJob(id: string): Promise<{
  status: string;
  attempt: number;
  heartbeatAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  error: string | null;
}> {
  const res = await db.execute<{
    status: string;
    attempt: number;
    heartbeat_at: string | null;
    started_at: string | null;
    completed_at: string | null;
    error: string | null;
  }>(
    sql`SELECT status, attempt, heartbeat_at, started_at, completed_at, error FROM agent_jobs WHERE id = ${id}`,
  );
  const r = res.rows[0]!;
  return {
    status: r.status,
    attempt: r.attempt,
    heartbeatAt: r.heartbeat_at,
    startedAt: r.started_at,
    completedAt: r.completed_at,
    error: r.error,
  };
}

async function countEvents(jobId: string): Promise<number> {
  const res = await db.execute<{ n: string }>(
    sql`SELECT count(*)::int AS n FROM agent_job_events WHERE job_id = ${jobId}`,
  );
  return Number(res.rows[0]!.n);
}

// Force a running job's liveness marker into the past so recoverStuckJobs sees it as stale.
async function ageHeartbeat(jobId: string, ms: number): Promise<void> {
  await db.execute(
    sql`UPDATE agent_jobs SET heartbeat_at = now() - make_interval(secs => ${ms / 1000}) WHERE id = ${jobId}`,
  );
}

// Force a job's enqueue time into the past so the pending-age watchdog sees it as orphaned.
async function ageCreatedAt(jobId: string, ms: number): Promise<void> {
  await db.execute(
    sql`UPDATE agent_jobs SET created_at = now() - make_interval(secs => ${ms / 1000}) WHERE id = ${jobId}`,
  );
}

// Truncate the job tables between tests so claimNextJob (which claims globally, oldest-first)
// only ever sees this test's rows. CASCADE clears agent_job_events too.
beforeEach(async () => {
  await db.execute(sql`TRUNCATE agent_jobs, agent_job_events, chat_messages RESTART IDENTITY CASCADE`);
});

// NB: we deliberately do NOT pool.end() here. The pool is the process-global cached client
// (client.ts pins it on globalThis.__pgPool off-production), and with this config every
// *.itest.ts file shares ONE forked worker (fileParallelism:false, maxWorkers:1) and thus
// ONE pool instance. Ending it per-file would make the second integration file's first query
// throw "Cannot use a pool after calling end". Vitest reaps the worker process at run end,
// which releases the pool's sockets — so cleanup is the runner's job, not this file's.

describe('claimNextJob re-claim clears events + bumps attempt (real PG)', () => {
  it('a recovered re-claim DELETEs the prior attempt transcript and bumps attempt to 2', async () => {
    const userId = await createUser();
    const jobId = await enqueueJob({ userId, type: 'chat_turn', payload: { message: 'hi' } });

    // First claim: pending → running, attempt 0 → 1, heartbeat set.
    const claim1 = await claimNextJob();
    expect(claim1?.id).toBe(jobId);
    expect(claim1?.status).toBe('running');
    expect(claim1?.attempt).toBe(1);
    expect(claim1?.heartbeatAt).not.toBeNull();
    const job1 = await readJob(jobId);
    expect(job1.status).toBe('running');
    expect(job1.attempt).toBe(1);
    expect(job1.heartbeatAt).not.toBeNull();

    // Write a couple of events under attempt 1 (the partial transcript of a dying run).
    await appendJobEvent(jobId, 1, 'tool_use', { name: 'echo' });
    await appendJobEvent(jobId, 1, 'tool_result', { ok: true });
    expect(await countEvents(jobId)).toBe(2);

    // The worker "dies": its heartbeat goes stale, recovery resets it to pending.
    await ageHeartbeat(jobId, RECOVERY_STALE_MS + 60_000);
    const recovered = await recoverStuckJobs();
    expect(recovered).toBe(1);
    const afterRecover = await readJob(jobId);
    expect(afterRecover.status).toBe('pending');
    expect(afterRecover.startedAt).toBeNull();
    // attempt is NOT bumped by recovery — only by the (re-)claim.
    expect(afterRecover.attempt).toBe(1);
    // The stale transcript is still present (it's the re-claim, not recovery, that clears it).
    expect(await countEvents(jobId)).toBe(2);

    // Re-claim: the CTE's DELETE must run and the UPDATE must see attempt 1 → 2.
    const claim2 = await claimNextJob();
    expect(claim2?.id).toBe(jobId);
    expect(claim2?.attempt).toBe(2);
    expect(claim2?.status).toBe('running');
    // THE load-bearing assertion: the prior attempt's events are really GONE (real DELETE
    // inside the claim CTE — a CTE not seeing its own delete would leave them).
    expect(await countEvents(jobId)).toBe(0);
    expect(await listJobEvents(jobId)).toHaveLength(0);
  });
});

describe('recoverStuckJobs predicate (real coalesce/make_interval/now)', () => {
  it('resets a stale-heartbeat running job but NOT a fresh one', async () => {
    const userId = await createUser();
    const stale = await enqueueJob({ userId, type: 'close_day', payload: { date: '2026-06-01' } });
    const fresh = await enqueueJob({ userId, type: 'close_day', payload: { date: '2026-06-02' } });

    // Put both into 'running' with a heartbeat (skip claimNextJob — it serializes per-user via
    // the advisory lock, so it would only claim one at a time; we're testing the recovery
    // predicate, not the claim, so set state directly).
    await db.execute(
      sql`UPDATE agent_jobs SET status = 'running', started_at = now(), heartbeat_at = now() WHERE id IN (${stale}, ${fresh})`,
    );
    await ageHeartbeat(stale, RECOVERY_STALE_MS + 30_000); // clearly past the window
    // fresh keeps a now() heartbeat (well inside the window)

    const recovered = await recoverStuckJobs();
    expect(recovered).toBe(1);
    expect((await readJob(stale)).status).toBe('pending');
    expect((await readJob(fresh)).status).toBe('running');
  });

  it('falls back to started_at when heartbeat_at IS NULL', async () => {
    const userId = await createUser();
    const legacy = await enqueueJob({ userId, type: 'close_day', payload: { date: '2026-06-03' } });
    // Legacy/pre-heartbeat shape: running, NULL heartbeat, an OLD started_at.
    await db.execute(
      sql`UPDATE agent_jobs SET status = 'running', heartbeat_at = NULL, started_at = now() - make_interval(secs => ${(RECOVERY_STALE_MS + 30_000) / 1000}) WHERE id = ${legacy}`,
    );
    expect((await readJob(legacy)).heartbeatAt).toBeNull();

    const recovered = await recoverStuckJobs();
    expect(recovered).toBe(1);
    expect((await readJob(legacy)).status).toBe('pending');
  });

  it('does NOT reset a running job whose started_at is recent and heartbeat_at IS NULL', async () => {
    const userId = await createUser();
    const young = await enqueueJob({ userId, type: 'close_day', payload: { date: '2026-06-04' } });
    await db.execute(
      sql`UPDATE agent_jobs SET status = 'running', heartbeat_at = NULL, started_at = now() WHERE id = ${young}`,
    );
    const recovered = await recoverStuckJobs();
    expect(recovered).toBe(0);
    expect((await readJob(young)).status).toBe('running');
  });
});

describe('recoverStuckPending — pending-age watchdog (Md5, real PG)', () => {
  it('FAILS a serialized pending turn older than the threshold (frees the index + composer)', async () => {
    const userId = await createUser();
    const jobId = await enqueueJob({ userId, type: 'chat_turn', payload: { message: 'hi' } });
    // Orphaned: the runner thread that should have claimed it died; it's still pending and old.
    await ageCreatedAt(jobId, pendingMaxMs() + 60_000);

    const failed = await recoverStuckPending();
    expect(failed).toBe(1);

    const after = await readJob(jobId);
    // Failed (NOT re-pended) so the one-active-chat unique index frees + the composer unlocks.
    expect(after.status).toBe('failed');
    expect(after.completedAt).not.toBeNull();
    expect(after.error).toContain('pending');
  });

  it('does NOT touch a freshly-enqueued pending turn (within the threshold)', async () => {
    const userId = await createUser();
    const jobId = await enqueueJob({ userId, type: 'chat_turn', payload: { message: 'hi' } });
    // created_at = now() (well inside PENDING_MAX_MS) — a legitimately-waiting turn.
    const failed = await recoverStuckPending();
    expect(failed).toBe(0);
    expect((await readJob(jobId)).status).toBe('pending');
  });

  it('does NOT touch an old pending exercise_research job (it backlogs legitimately)', async () => {
    const userId = await createUser();
    const research = await enqueueJob({ userId, type: 'exercise_research', payload: { slug: 'x' } });
    await ageCreatedAt(research, pendingMaxMs() + 60_000);

    const failed = await recoverStuckPending();
    expect(failed).toBe(0);
    expect((await readJob(research)).status).toBe('pending');
  });

  it('does NOT touch a running job (only pending is a candidate)', async () => {
    const userId = await createUser();
    const jobId = await enqueueJob({ userId, type: 'close_day', payload: { date: '2026-06-09' } });
    await db.execute(
      sql`UPDATE agent_jobs SET status = 'running', started_at = now(), heartbeat_at = now() WHERE id = ${jobId}`,
    );
    await ageCreatedAt(jobId, pendingMaxMs() + 60_000); // old, but running

    const failed = await recoverStuckPending();
    expect(failed).toBe(0);
    expect((await readJob(jobId)).status).toBe('running');
  });

  it('also fails an old pending close_day (both serialized types are in scope)', async () => {
    const userId = await createUser();
    const jobId = await enqueueJob({ userId, type: 'close_day', payload: { date: '2026-06-10' } });
    await ageCreatedAt(jobId, pendingMaxMs() + 60_000);

    expect(await recoverStuckPending()).toBe(1);
    expect((await readJob(jobId)).status).toBe('failed');
  });
});

describe('attempt + status guards — the zombie defense (real PG)', () => {
  it('markJobDone with a stale attempt is a no-op; the current attempt wins; a second is a no-op', async () => {
    const userId = await createUser();
    const jobId = await enqueueJob({ userId, type: 'chat_turn', payload: {} });
    const claim = await claimNextJob();
    const attempt = claim!.attempt; // 1
    expect((await readJob(jobId)).status).toBe('running');

    // A zombie from a superseded attempt (attempt 99) tries to finish the row → 0 rows changed.
    await markJobDone(jobId, 99);
    expect((await readJob(jobId)).status).toBe('running');

    // The live attempt finishes it → done.
    await markJobDone(jobId, attempt);
    const done = await readJob(jobId);
    expect(done.status).toBe('done');
    expect(done.completedAt).not.toBeNull();
    const completedAt = done.completedAt;

    // A SECOND markJobDone at the SAME attempt must be a no-op (status guard: already 'done',
    // not 'running') — completed_at must not change (raw timestamp string equality).
    await markJobDone(jobId, attempt);
    const stillDone = await readJob(jobId);
    expect(stillDone.status).toBe('done');
    expect(stillDone.completedAt).toBe(completedAt);
  });

  it('markJobFailed cannot flip an already-done row (status guard)', async () => {
    const userId = await createUser();
    const jobId = await enqueueJob({ userId, type: 'chat_turn', payload: {} });
    const claim = await claimNextJob();
    await markJobDone(jobId, claim!.attempt);
    expect((await readJob(jobId)).status).toBe('done');

    // A late zombie failure at the same attempt must NOT flip done → failed.
    await markJobFailed(jobId, claim!.attempt, 'too late');
    const after = await readJob(jobId);
    expect(after.status).toBe('done');
    expect(after.error).toBeNull();
  });

  it('appendJobEvent from a stale attempt inserts 0 rows (conditional WHERE EXISTS)', async () => {
    const userId = await createUser();
    const jobId = await enqueueJob({ userId, type: 'chat_turn', payload: {} });
    const claim = await claimNextJob();
    const attempt = claim!.attempt; // 1

    // A live-attempt event lands.
    await appendJobEvent(jobId, attempt, 'final', { text: 'ok' });
    expect(await countEvents(jobId)).toBe(1);

    // A zombie old/wrong-attempt event must NOT land (the WHERE EXISTS … attempt=? guard).
    await appendJobEvent(jobId, 99, 'final', { text: 'zombie' });
    expect(await countEvents(jobId)).toBe(1);

    // Sanity: the surviving event is the live one, not the zombie.
    const events = await listJobEvents(jobId);
    expect(events).toHaveLength(1);
    expect((events[0]!.payload as { text: string }).text).toBe('ok');
  });
});

describe('upsertAssistantTurnMessage — one reply per turn, idempotent (the F3 fix on real PG)', () => {
  it('insert then upsert SAME turnId → exactly 1 row, content + metadata replaced', async () => {
    const userId = await createUser();
    const jobId = await enqueueJob({ userId, type: 'chat_turn', payload: {} });

    // First write (insert). If the partial-index targetWhere inference were wrong (the F3 bug),
    // THIS call would throw "no unique or exclusion constraint matching the ON CONFLICT
    // specification" against real PG — exactly what unit mocks can't catch.
    await upsertAssistantTurnMessage({
      turnId: jobId,
      userId,
      goalId: null,
      content: 'pierwsza odpowiedź',
      metadata: { kind: 'comeback_opener' },
    });

    // Re-run of the same turn (recovery replay) → must REPLACE, not duplicate.
    await upsertAssistantTurnMessage({
      turnId: jobId,
      userId,
      goalId: null,
      content: 'druga odpowiedź',
      metadata: { cta: 'install_pwa' },
    });

    const res = await db.execute<{ content: string; metadata: unknown; n: string }>(sql`
      SELECT content, metadata FROM chat_messages
      WHERE turn_id = ${jobId} AND role = 'assistant'
    `);
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]!.content).toBe('druga odpowiedź');
    expect(res.rows[0]!.metadata).toEqual({ cta: 'install_pwa' });
  });
});

describe('proactive onConflictDoNothing — one proactive row per job (B4 dedup, real PG)', () => {
  it('two inserts with the SAME source_job_id collapse to exactly 1 row', async () => {
    const userId = await createUser();
    const jobId = await enqueueJob({ userId, type: 'close_day', payload: {} });

    // Reproduce proactive-chat.ts's insert shape directly (the tool pulls userId/jobId from
    // its ctx; here we exercise the onConflictDoNothing + partial-index inference on real PG,
    // which is the dedup guarantee under close_day re-run).
    const insertProactive = (content: string) =>
      db
        .insert(chatMessages)
        .values({
          userId,
          goalId: null,
          role: 'assistant',
          source: 'proactive',
          sourceJobId: jobId,
          content,
        })
        .onConflictDoNothing({
          target: chatMessages.sourceJobId,
          where: sql`${chatMessages.source} = 'proactive' and ${chatMessages.sourceJobId} is not null`,
        })
        .returning({ id: chatMessages.id });

    const first = await insertProactive('pierwsza wiadomość');
    expect(first).toHaveLength(1); // a real insert returns the row

    const second = await insertProactive('druga wiadomość');
    expect(second).toHaveLength(0); // the re-run no-ops (RETURNING gates the E1 push)

    const res = await db.execute<{ n: string; content: string }>(sql`
      SELECT count(*)::int AS n, max(content) AS content FROM chat_messages
      WHERE source_job_id = ${jobId} AND source = 'proactive'
    `);
    expect(Number(res.rows[0]!.n)).toBe(1);
    // The FIRST insert won (DoNothing keeps the original row, never overwrites).
    expect(res.rows[0]!.content).toBe('pierwsza wiadomość');
  });
});

describe('idempotency key — lost-ack re-attach (m7, real PG)', () => {
  // Count active (pending|running) chat_turn rows for a user, straight from the DB.
  async function countActiveChatTurns(userId: string): Promise<number> {
    const res = await db.execute<{ n: string }>(sql`
      SELECT count(*)::int AS n FROM agent_jobs
      WHERE user_id = ${userId} AND type = 'chat_turn' AND status IN ('pending','running')
    `);
    return Number(res.rows[0]!.n);
  }

  it('re-attach: the lookup finds the active turn by its payload requestId', async () => {
    const userId = await createUser();
    const requestId = crypto.randomUUID();

    // The original ack: one atomic enqueue, requestId stored in the payload (as the route does).
    const turnId = await enqueueChatTurnWithUserMessage({
      userId,
      goalId: null,
      payload: { role: 'chat', message: 'cześć', goalId: null, requestId },
      userContent: 'cześć',
      userMetadata: null,
    });
    expect(await countActiveChatTurns(userId)).toBe(1);

    // The lost-ack retry's lookup (the `payload->>'requestId'` scan against real PG, incl.
    // jsonb operator semantics) → re-attaches to the SAME turn instead of inserting a 2nd.
    const found = await findRecentChatTurnByRequestId(userId, requestId);
    expect(found).toBe(turnId);

    // The re-attach returned the existing id; NO second turn was enqueued → still ONE active row
    // (so the one-active-chat unique index never had to 409 the user's own in-flight turn).
    expect(await countActiveChatTurns(userId)).toBe(1);
  });

  it('a DIFFERENT requestId does NOT match (a real fork would 409, not re-attach)', async () => {
    const userId = await createUser();
    await enqueueChatTurnWithUserMessage({
      userId,
      goalId: null,
      payload: { role: 'chat', message: 'cześć', goalId: null, requestId: crypto.randomUUID() },
      userContent: 'cześć',
      userMetadata: null,
    });
    // A genuinely-different send carries a different key → no re-attach candidate.
    expect(await findRecentChatTurnByRequestId(userId, crypto.randomUUID())).toBeNull();
  });

  it('re-attaches to a DONE turn within the window (a lost ack that landed after completion)', async () => {
    const userId = await createUser();
    const requestId = crypto.randomUUID();
    const turnId = await enqueueChatTurnWithUserMessage({
      userId,
      goalId: null,
      payload: { role: 'chat', message: 'cześć', goalId: null, requestId },
      userContent: 'cześć',
      userMetadata: null,
    });
    // Claim + finish the turn so it's terminal. The turn-stream SSE replays a done job's persisted
    // events + final reply, so the retry MUST re-attach (not fork a duplicate + a 2nd billed run).
    await claimNextJob();
    const after = await readJob(turnId);
    await markJobDone(turnId, after.attempt);
    expect((await readJob(turnId)).status).toBe('done');

    expect(await findRecentChatTurnByRequestId(userId, requestId)).toBe(turnId);
  });

  it('re-attaches to a FAILED turn (retryFailedTurn mints a fresh key, so a same-key hit is a lost ack)', async () => {
    const userId = await createUser();
    const requestId = crypto.randomUUID();
    const turnId = await enqueueChatTurnWithUserMessage({
      userId,
      goalId: null,
      payload: { role: 'chat', message: 'cześć', goalId: null, requestId },
      userContent: 'cześć',
      userMetadata: null,
    });
    await claimNextJob();
    const after = await readJob(turnId);
    await markJobFailed(turnId, after.attempt, 'boom');
    expect((await readJob(turnId)).status).toBe('failed');

    expect(await findRecentChatTurnByRequestId(userId, requestId)).toBe(turnId);
  });

  it('does NOT match a turn older than the recent window (a stale requestId from a much-later reload)', async () => {
    const userId = await createUser();
    const requestId = crypto.randomUUID();
    const turnId = await enqueueChatTurnWithUserMessage({
      userId,
      goalId: null,
      payload: { role: 'chat', message: 'cześć', goalId: null, requestId },
      userContent: 'cześć',
      userMetadata: null,
    });
    await claimNextJob();
    const after = await readJob(turnId);
    await markJobDone(turnId, after.attempt);
    // Backdate the row past the 10-minute window — the server-side now()-interval bound excludes it,
    // so an old key resurfacing on a much-later reload can't re-attach to a stale turn.
    await db.execute(
      sql`UPDATE agent_jobs SET created_at = now() - interval '11 minutes' WHERE id = ${turnId}`,
    );

    expect(await findRecentChatTurnByRequestId(userId, requestId)).toBeNull();
  });

  it('is scoped to the user (another user’s same-key turn is invisible)', async () => {
    const a = await createUser();
    const b = await createUser();
    const requestId = crypto.randomUUID();
    await enqueueChatTurnWithUserMessage({
      userId: a,
      goalId: null,
      payload: { role: 'chat', message: 'a', goalId: null, requestId },
      userContent: 'a',
      userMetadata: null,
    });
    // User b never enqueued anything → no re-attach, even with the identical key.
    expect(await findRecentChatTurnByRequestId(b, requestId)).toBeNull();
  });
});
