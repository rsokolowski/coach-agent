import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

// Task 5 — the idempotency re-attach lookup (§16 m7). A lost-ack client retry carries the SAME
// requestId; the ack re-attaches to the turn the original POST committed instead of enqueuing a
// duplicate (a duplicate user message + a second LLM-billed run). The bug: the old lookup matched
// only ('pending','running'), so a retry landing AFTER the turn finished found nothing and forked
// a new turn. The turn-stream SSE replays a terminal job's persisted events + final and closes
// (src/server/jobs/turn-stream.ts ~78), so re-attaching to a done/failed turn gives the client the
// full reply — the lookup must therefore cover terminal turns too, bounded to a recent window.
//
// The query is built with drizzle's query builder, so we capture the WHERE predicate and compile
// it through the REAL PgDialect to assert the actual SQL (status coverage + the server-side
// now()-interval window). Behavior (id vs null) is asserted from the mocked row set.
const { store, capture } = vi.hoisted(() => ({
  store: { rows: [] as { id: string }[] },
  capture: { where: undefined as SQL | undefined },
}));

vi.mock('@/server/db/client', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (cond: SQL) => {
          capture.where = cond;
          return {
            orderBy: () => ({
              limit: async () => store.rows,
            }),
          };
        },
      }),
    }),
  },
}));

import { findRecentChatTurnByRequestId } from '@/server/db/queries';

const dialect = new PgDialect();

function whereSql(): { text: string; params: unknown[] } {
  if (!capture.where) throw new Error('where predicate was not captured');
  const { sql, params } = dialect.sqlToQuery(capture.where);
  return { text: sql.toLowerCase().replace(/\s+/g, ' '), params };
}

beforeEach(() => {
  store.rows = [];
  capture.where = undefined;
});

describe('findRecentChatTurnByRequestId (Task 5)', () => {
  it('returns the matching turn id and passes userId + requestId as bound params', async () => {
    store.rows = [{ id: 'turn-orig' }];
    const id = await findRecentChatTurnByRequestId('u1', 'req-123');
    expect(id).toBe('turn-orig');
    const { params } = whereSql();
    expect(params).toContain('u1');
    expect(params).toContain('req-123');
  });

  it('returns null when no row matches', async () => {
    store.rows = [];
    expect(await findRecentChatTurnByRequestId('u1', 'req-123')).toBeNull();
  });

  it('matches TERMINAL turns too — status set includes done AND failed (not just active)', async () => {
    store.rows = [{ id: 'turn-done' }];
    await findRecentChatTurnByRequestId('u1', 'req-123');
    const { text } = whereSql();
    // A retry after the turn finished must re-attach (the stream replays a done/failed job's
    // events + final and closes). done + failed are both re-attach candidates.
    expect(text).toContain("'done'");
    expect(text).toContain("'failed'");
    // Still covers the original active case.
    expect(text).toContain("'pending'");
    expect(text).toContain("'running'");
    // 'failed' is included on purpose: retryFailedTurn (useChatStream) mints a FRESH requestId,
    // so a same-requestId hit on a failed turn is a lost ack, not a deliberate retry.
  });

  it('bounds the lookup to a recent window computed SERVER-SIDE (now() - interval), scoping created_at', async () => {
    store.rows = [{ id: 'turn-done' }];
    await findRecentChatTurnByRequestId('u1', 'req-123');
    const { text } = whereSql();
    // The window must be a DB-clock expression, not a JS Date bound param — no µs-vs-ms hazard.
    expect(text).toContain('now() - interval');
    expect(text).toContain('created_at');
  });
});
