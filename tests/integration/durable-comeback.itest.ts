/**
 * Task 2 — REAL-Postgres integration test for the durable comeback opener.
 *
 * The comeback opener becomes a BACKGROUND, advisory-lock-serialized `comeback_turn` (spec
 * phase 6). This suite proves the correctness-critical guarantees against a real
 * postgres:16-alpine (globalSetup), reading back row state rather than asserting SQL strings:
 *   1. SERIALIZATION — a comeback_turn cannot run concurrently with a chat_turn holding the
 *      per-user exec lock; processOneJob requeues it (the anti-re-answer ordering).
 *   2. HISTORY ORDERING — after a chat_turn commits its assistant reply (turn_id), the
 *      comeback_turn's listRecentChatMessages read includes it (so the opener can't re-answer).
 *   3. DELIVERY SHAPE — runComebackTurn writes exactly one source='proactive', role='assistant',
 *      metadata.kind='comeback_opener' row with turn_id = job.id.
 *   4. IDEMPOTENCY — running runComebackTurn twice for one job id → exactly one row.
 *   5. FORK-PREVENTION — hasActiveComebackJob true while pending/running, false after terminal.
 *
 * runAgent is STUBBED (vi.mock) so the test needs no LLM — only the DB and the advisory lock
 * are real. The container URI is set as DATABASE_URL by global-setup.ts before @/server/db/client
 * loads, so `db`/`pool` below are the REAL pooled client.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';

// Stub the agent loop: runComebackTurn drives it, but we want determinism and no LLM. The mock
// yields a single `final` (greeting + form) and records the input so we can assert the history
// the handler loaded (the anti-re-answer guarantee). A ref lets individual tests override.
const agentInputs: Array<Record<string, unknown>> = [];
const finalOverride: { current: Record<string, unknown> } = {
  current: { type: 'final', text: 'Cześć, co się działo?', goalId: undefined },
};
vi.mock('@/server/agent/loop', () => ({
  runAgent: vi.fn((input: Record<string, unknown>) => {
    agentInputs.push(input);
    return (async function* () {
      const f = { ...finalOverride.current };
      if (f.goalId === undefined) f.goalId = input.activeGoalId;
      yield f;
    })();
  }),
}));

import { db, pool } from '@/server/db/client';
import { agentJobs, chatMessages, goals, planItems } from '@/server/db/schema';
import {
  claimNextJob,
  enqueueJob,
  hasActiveComebackJob,
  listRecentChatMessages,
  markJobDone,
  recoverStuckPending,
} from '@/server/db/queries';
import { pendingMaxMs } from '@/server/jobs/constants';
import { enqueueComebackTurn } from '@/server/jobs/enqueue';
import { runComebackTurn } from '@/server/jobs/handlers/comeback-turn';
import { processOneJob } from '@/server/jobs/runner';
import { acquireUserExecLock } from '@/server/jobs/exec-lock';

async function createUser(): Promise<string> {
  const id = crypto.randomUUID();
  await db.execute(sql`INSERT INTO "user" (id, email) VALUES (${id}, ${`itest-${id}@example.test`})`);
  return id;
}

async function createActiveGoal(userId: string, name = 'Mój cel'): Promise<string> {
  const [g] = await db
    .insert(goals)
    .values({ userId, name, status: 'active' })
    .returning({ id: goals.id });
  return g!.id;
}

// An unclosed day = a plan_items row dated in the past with NO matching day_summaries row.
async function addUnclosedDay(userId: string, goalId: string, plannedDate: string): Promise<void> {
  await db.insert(planItems).values({
    goalId,
    plannedDate,
    type: 'work',
    planned: { title: 'Sesja' },
  });
}

async function readAssistantTurnRows(turnId: string): Promise<
  Array<{ role: string; source: string; content: string; metadata: unknown }>
> {
  const res = await db.execute<{ role: string; source: string; content: string; metadata: unknown }>(sql`
    SELECT role, source, content, metadata FROM chat_messages
    WHERE turn_id = ${turnId} AND role = 'assistant'
    ORDER BY created_at
  `);
  return res.rows;
}

beforeEach(async () => {
  await db.execute(
    sql`TRUNCATE agent_jobs, agent_job_events, chat_messages, day_summaries, plan_items, goals RESTART IDENTITY CASCADE`,
  );
  vi.mocked(await import('@/server/agent/loop')).runAgent.mockClear();
  agentInputs.length = 0;
  finalOverride.current = { type: 'final', text: 'Cześć, co się działo?', goalId: undefined };
});

describe('comeback opener — delivery shape + idempotency (real PG)', () => {
  it('writes exactly one source=proactive, role=assistant, kind=comeback_opener row keyed by turn_id', async () => {
    const userId = await createUser();
    const goalId = await createActiveGoal(userId);
    await addUnclosedDay(userId, goalId, '2026-06-10');
    const jobId = await enqueueComebackTurn({ userId, goalId, resume: false });
    const job = { ...(await db.select().from(agentJobs).where(sql`id = ${jobId}`))[0]!, attempt: 1 };

    await runComebackTurn(job as never);

    const rows = await readAssistantTurnRows(jobId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.role).toBe('assistant');
    expect(rows[0]!.source).toBe('proactive');
    expect(rows[0]!.content).toBe('Cześć, co się działo?');
    expect((rows[0]!.metadata as { kind?: string }).kind).toBe('comeback_opener');
  });

  it('running runComebackTurn TWICE for the same job id → exactly ONE row (turn_id upsert)', async () => {
    const userId = await createUser();
    const goalId = await createActiveGoal(userId);
    await addUnclosedDay(userId, goalId, '2026-06-10');
    const jobId = await enqueueComebackTurn({ userId, goalId, resume: false });
    const job = { ...(await db.select().from(agentJobs).where(sql`id = ${jobId}`))[0]!, attempt: 1 };

    await runComebackTurn(job as never);
    // Second run carries a different reply (recovery replay) → must REPLACE, not duplicate.
    finalOverride.current = { type: 'final', text: 'Cześć ponownie!', goalId: undefined };
    await runComebackTurn(job as never);

    const rows = await readAssistantTurnRows(jobId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.content).toBe('Cześć ponownie!');
    expect(rows[0]!.source).toBe('proactive');
  });

  it('writes NOTHING when the unclosed-days banner went stale (re-checked at run time)', async () => {
    const userId = await createUser();
    const goalId = await createActiveGoal(userId);
    // No unclosed day added → listUnclosedDays returns [] at run time.
    const jobId = await enqueueComebackTurn({ userId, goalId, resume: false });
    const job = { ...(await db.select().from(agentJobs).where(sql`id = ${jobId}`))[0]!, attempt: 1 };

    await runComebackTurn(job as never);
    expect(await readAssistantTurnRows(jobId)).toHaveLength(0);
  });
});

describe('comeback opener — history ordering (the anti-re-answer guarantee, real PG)', () => {
  it("the handler's listRecentChatMessages read includes a chat_turn's committed assistant reply", async () => {
    const userId = await createUser();
    const goalId = await createActiveGoal(userId);
    await addUnclosedDay(userId, goalId, '2026-06-10');

    // Simulate a PRIOR chat_turn that already committed: a user question + the coach's reply
    // (the reply the in-request prod bug re-answered). Both are in history BEFORE the opener.
    await db.insert(chatMessages).values({
      userId, goalId, role: 'user', source: 'chat', content: 'czy mam dziś trenować?',
    });
    await db.insert(chatMessages).values({
      userId, goalId, role: 'assistant', source: 'chat', content: 'Tak — zrób dzisiejszą sesję.',
    });

    const jobId = await enqueueComebackTurn({ userId, goalId, resume: false });
    const job = { ...(await db.select().from(agentJobs).where(sql`id = ${jobId}`))[0]!, attempt: 1 };
    await runComebackTurn(job as never);

    // The opener's runAgent input must carry the prior reply in recentMessages (oldest-first),
    // so the opener sees the coach already answered and cannot re-answer.
    expect(agentInputs).toHaveLength(1);
    const recent = agentInputs[0]!.recentMessages as Array<{ role: string; content: string }>;
    const contents = recent.map((m) => m.content);
    expect(contents).toContain('czy mam dziś trenować?');
    expect(contents).toContain('Tak — zrób dzisiejszą sesję.');
    // No drop-newest: the assistant reply (the newest message) survives.
    expect(recent.at(-1)).toMatchObject({ role: 'assistant', content: 'Tak — zrób dzisiejszą sesję.' });

    // Sanity: the same read straight from the query helper agrees (newest-first).
    const fromDb = await listRecentChatMessages(userId, goalId, 10);
    expect(fromDb.map((m) => m.content)).toContain('Tak — zrób dzisiejszą sesję.');
  });
});

describe('comeback opener — serialization behind the exec lock (real PG)', () => {
  it('a claimed comeback_turn requeues when the per-user exec lock is held (no concurrent run)', async () => {
    const userId = await createUser();
    const goalId = await createActiveGoal(userId);
    await addUnclosedDay(userId, goalId, '2026-06-10');
    const jobId = await enqueueComebackTurn({ userId, goalId, resume: false });

    // Simulate an in-flight chat_turn for this user by holding the exec lock manually.
    const lock = await acquireUserExecLock(userId);
    expect(lock).not.toBeNull();

    // processOneJob claims the comeback_turn but finds the lock contended → requeues it (no run).
    const ran = await processOneJob();
    expect(ran).toBe(false);
    const { runAgent } = await import('@/server/agent/loop');
    expect(vi.mocked(runAgent)).not.toHaveBeenCalled();
    // The job is back to pending (re-claimable once the lock frees), NOT stranded running.
    const after = await db.execute<{ status: string }>(
      sql`SELECT status FROM agent_jobs WHERE id = ${jobId}`,
    );
    expect(after.rows[0]!.status).toBe('pending');
    expect(await readAssistantTurnRows(jobId)).toHaveLength(0);

    // Release the lock (the chat_turn committed) and process again → now it runs to completion.
    await lock!.release();
    const ran2 = await processOneJob();
    expect(ran2).toBe(true);
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(1);
    const done = await db.execute<{ status: string }>(
      sql`SELECT status FROM agent_jobs WHERE id = ${jobId}`,
    );
    expect(done.rows[0]!.status).toBe('done');
    expect(await readAssistantTurnRows(jobId)).toHaveLength(1);
  });
});

describe('comeback opener — fork-prevention lifecycle (real PG)', () => {
  it('hasActiveComebackJob is true while pending/running, false after terminal', async () => {
    const userId = await createUser();
    const goalId = await createActiveGoal(userId);
    await addUnclosedDay(userId, goalId, '2026-06-10');

    expect(await hasActiveComebackJob(userId)).toBe(false); // none yet

    const jobId = await enqueueComebackTurn({ userId, goalId, resume: false });
    expect(await hasActiveComebackJob(userId)).toBe(true); // pending

    // Claim it (pending → running) and confirm still active.
    const claimed = await claimNextJob();
    expect(claimed?.id).toBe(jobId);
    expect(await hasActiveComebackJob(userId)).toBe(true); // running

    // Terminal → no longer active (the ack guard frees a new opener).
    await markJobDone(jobId, claimed!.attempt);
    expect(await hasActiveComebackJob(userId)).toBe(false);
  });

  it('recoverStuckPending FAILS an orphaned pending comeback_turn (else hasActiveComebackJob wedges forever)', async () => {
    const userId = await createUser();
    const goalId = await createActiveGoal(userId);
    await addUnclosedDay(userId, goalId, '2026-06-10');
    const jobId = await enqueueComebackTurn({ userId, goalId, resume: false });
    expect(await hasActiveComebackJob(userId)).toBe(true);

    // Orphaned: the runner thread that should have claimed it died; it's still pending and old.
    await db.execute(
      sql`UPDATE agent_jobs SET created_at = now() - make_interval(secs => ${(pendingMaxMs() + 60_000) / 1000}) WHERE id = ${jobId}`,
    );

    // comeback_turn is a serialized type, so the pending-age watchdog must fail it (mirrors
    // chat_turn/close_day) — otherwise the ack guard returns true forever and the opener is
    // permanently suppressed for this user.
    expect(await recoverStuckPending()).toBe(1);
    const after = await db.execute<{ status: string }>(
      sql`SELECT status FROM agent_jobs WHERE id = ${jobId}`,
    );
    expect(after.rows[0]!.status).toBe('failed');
    // The fork guard now frees a future opener.
    expect(await hasActiveComebackJob(userId)).toBe(false);
  });
});

// Keep the pool open for the shared forked worker (mirrors durable-recovery.itest.ts).
void pool;
