import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// B3: the attempt model. claimNextJob bumps attempt + clears prior events on (re-)claim;
// markJobDone/markJobFailed/appendJobEvent are guarded on (id, attempt) (+ status='running'
// for the terminal writes) so a superseded/zombie attempt's write is a no-op; requeueJob
// bumps attempt. All of these are raw `db.execute(sql`…`)` so we compile through drizzle's
// REAL dialect and assert BOTH the predicate text AND the bound params (the attempt value
// is where the guard lives — a naive text-only scrape would miss it).
const dialect = new PgDialect();
const executeCalls: { text: string; params: unknown[] }[] = [];
const executeResult: { current: { rows: unknown[] } } = { current: { rows: [] } };

vi.mock('@/server/db/client', () => {
  const execute = vi.fn((query: SQL) => {
    const { sql, params } = dialect.sqlToQuery(query);
    executeCalls.push({ text: sql, params });
    return Promise.resolve(executeResult.current);
  });
  return { db: { execute }, pool: {} };
});

import {
  claimNextJob,
  markJobDone,
  markJobFailed,
  appendJobEvent,
  requeueJob,
} from '@/server/db/queries';

beforeEach(() => {
  executeCalls.length = 0;
  executeResult.current = { rows: [] };
});

describe('claimNextJob — attempt model (B3)', () => {
  it('RETURNING includes attempt + heartbeatAt so job.attempt is a real number', async () => {
    executeResult.current = {
      rows: [{ id: 'j1', userId: 'u1', attempt: 1, heartbeatAt: new Date() }],
    };
    const job = await claimNextJob();
    expect(job).not.toBeNull();
    // The claim must run as ONE statement (DELETE + UPDATE + RETURNING atomically) — a
    // single db.execute call returns the freshly-bumped row.
    expect(executeCalls).toHaveLength(1);
    // Normalize runs of whitespace so the alias assertion isn't brittle to formatting.
    const sql = executeCalls[0]!.text.toLowerCase().replace(/\s+/g, ' ');
    // The RETURNING list aliases the new columns (B1 review flagged they were missing).
    expect(sql).toContain('attempt');
    expect(sql).toContain('heartbeat_at as "heartbeatat"');
  });

  it('bumps attempt on (re-)claim and clears the prior event transcript', async () => {
    executeResult.current = { rows: [{ id: 'j1', attempt: 2 }] };
    await claimNextJob();
    const sql = executeCalls[0]!.text.toLowerCase();
    // attempt = attempt + 1 (monotonic counter; a first claim makes it 1, a re-claim 2, …).
    expect(sql).toContain('attempt = agent_jobs.attempt + 1');
    // Prior partial transcript is discarded so the next attempt replays cleanly (§7).
    expect(sql).toContain('delete from agent_job_events');
    expect(sql).toContain('where job_id =');
    // heartbeat_at is set fresh at claim so a just-claimed row isn't immediately stale.
    expect(sql).toContain("status = 'running'");
    expect(sql).toContain('heartbeat_at = now()');
  });

  it('returns null when no pending job is claimable', async () => {
    executeResult.current = { rows: [] };
    expect(await claimNextJob()).toBeNull();
  });

  it('orders chat_turn before background types, then by created_at (chat-priority, C4)', async () => {
    executeResult.current = { rows: [{ id: 'j1', attempt: 1 }] };
    await claimNextJob();
    // Normalize whitespace so the ORDER BY assertion isn't brittle to formatting.
    const sql = executeCalls[0]!.text.toLowerCase().replace(/\s+/g, ' ');
    // chat_turn sorts ahead of background types (case → 0), then oldest-first within a class.
    // Interactive turns must not wait behind a queued exercise_research/close_day.
    expect(sql).toContain("case when j.type = 'chat_turn' then 0 else 1 end");
    expect(sql).toContain('j.created_at asc');
    // The CASE precedes created_at in the ORDER BY (priority is the primary sort key).
    const orderByIdx = sql.indexOf('order by');
    const caseIdx = sql.indexOf('case when j.type', orderByIdx);
    const createdIdx = sql.indexOf('j.created_at asc', orderByIdx);
    expect(caseIdx).toBeGreaterThan(orderByIdx);
    expect(caseIdx).toBeLessThan(createdIdx);
  });
});

describe('markJobDone — attempt + status guard (B3 / §16 M2)', () => {
  it('guards on (id, attempt) AND status=running, with DB now() for completed_at', async () => {
    await markJobDone('job-1', 3);
    expect(executeCalls).toHaveLength(1);
    const { text, params } = executeCalls[0]!;
    const sql = text.toLowerCase();
    expect(sql).toContain("status = 'done'");
    // DB now(), NOT a JS Date bound param (unify the clock — the M2 note).
    expect(sql).toContain('completed_at = now()');
    expect(sql).toContain('where id =');
    expect(sql).toContain('attempt =');
    // The status guard: a row already terminal (done/failed) is NOT flipped by a zombie.
    expect(sql).toContain("status = 'running'");
    // The id and attempt arrive as bound params (no interpolation).
    expect(params).toContain('job-1');
    expect(params).toContain(3);
  });
});

describe('markJobFailed — attempt + status guard (B3 / §16 M2)', () => {
  it('guards on (id, attempt) AND status=running and binds the error', async () => {
    await markJobFailed('job-2', 5, 'boom');
    expect(executeCalls).toHaveLength(1);
    const { text, params } = executeCalls[0]!;
    const sql = text.toLowerCase();
    expect(sql).toContain("status = 'failed'");
    expect(sql).toContain('completed_at = now()');
    expect(sql).toContain('where id =');
    expect(sql).toContain('attempt =');
    expect(sql).toContain("status = 'running'");
    expect(params).toContain('job-2');
    expect(params).toContain(5);
    expect(params).toContain('boom');
  });
});

describe('appendJobEvent — attempt guard (B3 / §16 M2)', () => {
  it('inserts only when the job is still at the given attempt (conditional insert)', async () => {
    await appendJobEvent('job-3', 7, 'final', { text: 'hi' });
    expect(executeCalls).toHaveLength(1);
    const { text, params } = executeCalls[0]!;
    const sql = text.toLowerCase();
    expect(sql).toContain('insert into agent_job_events');
    // Conditional on the job still being at this attempt — a zombie old attempt writes 0 rows.
    expect(sql).toContain('where exists');
    expect(sql).toContain('attempt =');
    expect(params).toContain('job-3');
    expect(params).toContain(7);
    expect(params).toContain('final');
  });
});

describe('requeueJob — bumps attempt (B3 / A-LOCK Stage-B minor)', () => {
  it('un-claims back to pending and increments attempt', async () => {
    await requeueJob('job-4');
    expect(executeCalls).toHaveLength(1);
    const sql = executeCalls[0]!.text.toLowerCase();
    expect(sql).toContain('update agent_jobs');
    expect(sql).toContain("status = 'pending'");
    expect(sql).toContain('started_at = null');
    expect(sql).toContain('attempt = agent_jobs.attempt + 1');
    expect(executeCalls[0]!.params).toContain('job-4');
  });
});
