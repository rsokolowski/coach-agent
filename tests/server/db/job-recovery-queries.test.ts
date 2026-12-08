import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// Capture the SQL passed to db.execute (recoverStuckJobs / bumpHeartbeat use raw `sql`
// templates). We compile each query through drizzle's REAL dialect so the test inspects
// both the predicate text AND the bound parameter values — the latter is where the
// ms->s staleness arithmetic lives, so dropping params (as a naive chunk-scrape would)
// would leave the most regression-prone line untested.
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

import { recoverStuckJobs, recoverStuckPending, bumpHeartbeat } from '@/server/db/queries';
import { RECOVERY_STALE_MS, pendingMaxMs } from '@/server/jobs/constants';

beforeEach(() => {
  executeCalls.length = 0;
  executeResult.current = { rows: [] };
});

describe('recoverStuckJobs', () => {
  it('resets running jobs keyed off a stale heartbeat_at, falling back to started_at', async () => {
    executeResult.current = { rows: [{ id: 'a' }, { id: 'b' }] };
    const n = await recoverStuckJobs();
    expect(n).toBe(2);
    expect(executeCalls).toHaveLength(1);
    const sql = executeCalls[0]!.text.toLowerCase();
    // Resets to pending, clears started_at.
    expect(sql).toContain("status = 'pending'");
    expect(sql).toContain('started_at = null');
    // Only running jobs are candidates.
    expect(sql).toContain("status = 'running'");
    // Liveness keys off heartbeat_at, with a started_at fallback when it is null.
    expect(sql).toContain('heartbeat_at');
    expect(sql).toContain('started_at');
    expect(sql).toContain('coalesce');
    expect(sql).toContain('make_interval');
  });

  it('passes RECOVERY_STALE_MS through to make_interval as SECONDS (ms->s) by default', async () => {
    executeResult.current = { rows: [] };
    const n = await recoverStuckJobs();
    expect(n).toBe(0);
    // The staleness window is the regression-prone line: assert the BOUND PARAM is the
    // ms value divided by 1000 (seconds), not the raw ms — a missing /1000 would make the
    // window 1000x too long and strand dead jobs for hours.
    expect(executeCalls[0]!.params).toContain(RECOVERY_STALE_MS / 1000);
    expect(executeCalls[0]!.params).not.toContain(RECOVERY_STALE_MS);
  });

  it('passes a custom staleness window through as seconds', async () => {
    executeResult.current = { rows: [{ id: '1' }, { id: '2' }, { id: '3' }] };
    expect(await recoverStuckJobs(60_000)).toBe(3);
    // The custom arg actually reaches the SQL as seconds (60), proving the param is honored.
    expect(executeCalls[0]!.params).toContain(60);
  });
});

describe('recoverStuckPending', () => {
  it('fails serialized-type pending jobs older than the threshold (status, completed_at, error)', async () => {
    executeResult.current = { rows: [{ id: 'a' }, { id: 'b' }] };
    const n = await recoverStuckPending();
    expect(n).toBe(2);
    expect(executeCalls).toHaveLength(1);
    const sql = executeCalls[0]!.text.toLowerCase();
    // The transition is pending → failed, terminal (completed_at) with an error string.
    expect(sql).toContain("status = 'failed'");
    expect(sql).toContain('completed_at = now()');
    expect(sql).toContain('error =');
    // Only PENDING jobs are candidates.
    expect(sql).toContain("status = 'pending'");
    // Scoped to the serialized composer types — NOT exercise_research (it backlogs legitimately).
    // comeback_turn is serialized (isSerializedType) and gates future openers via
    // hasActiveComebackJob, so a stranded pending one must be failed here too (else the comeback
    // opener is permanently suppressed for that user).
    expect(sql).toContain("type in ('chat_turn', 'close_day', 'comeback_turn')");
    expect(sql).not.toContain('exercise_research');
    // Age keyed off created_at via make_interval (DB clock).
    expect(sql).toContain('created_at');
    expect(sql).toContain('make_interval');
    expect(sql).toContain('now()');
  });

  it('passes pendingMaxMs() through to make_interval as SECONDS (ms->s) by default', async () => {
    executeResult.current = { rows: [] };
    const n = await recoverStuckPending();
    expect(n).toBe(0);
    expect(executeCalls[0]!.params).toContain(pendingMaxMs() / 1000);
    expect(executeCalls[0]!.params).not.toContain(pendingMaxMs());
  });

  it('passes a custom max-age window through as seconds', async () => {
    executeResult.current = { rows: [{ id: '1' }] };
    expect(await recoverStuckPending(120_000)).toBe(1);
    expect(executeCalls[0]!.params).toContain(120);
  });

  it('binds the error message as a param (no string interpolation)', async () => {
    executeResult.current = { rows: [] };
    await recoverStuckPending();
    expect(
      executeCalls[0]!.params.some(
        (p) => typeof p === 'string' && p.toLowerCase().includes('pending'),
      ),
    ).toBe(true);
  });
});

describe('bumpHeartbeat', () => {
  it('updates heartbeat_at = now() for the given job id', async () => {
    await bumpHeartbeat('job-xyz');
    expect(executeCalls).toHaveLength(1);
    const sql = executeCalls[0]!.text.toLowerCase();
    expect(sql).toContain('update agent_jobs');
    expect(sql).toContain('heartbeat_at = now()');
    expect(sql).toContain('where id =');
    // The job id is bound as a param (no string interpolation into the SQL).
    expect(executeCalls[0]!.params).toContain('job-xyz');
  });
});
