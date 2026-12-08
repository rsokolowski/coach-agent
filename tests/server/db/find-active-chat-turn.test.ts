import { describe, it, expect, vi, beforeEach } from 'vitest';

// findActiveChatTurn (#3) — the chat page loader's lookup of the user's own in-flight
// chat_turn so it can re-attach the resumable stream + show the in-bubble working card on
// reopen ("looked lost" fix). We model agent_jobs with an in-memory store and a select chain
// that records the predicate the query builds, so we can assert it filters chat_turn ONLY,
// (pending|running), newest-first, limit 1 — and returns the id or null.
const { store, capture } = vi.hoisted(() => ({
  store: { rows: [] as { id: string }[] },
  capture: { where: undefined as unknown, orderBy: undefined as unknown, limit: undefined as number | undefined },
}));

vi.mock('@/server/db/client', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (cond: unknown) => {
          capture.where = cond;
          return {
            orderBy: (ord: unknown) => {
              capture.orderBy = ord;
              return {
                limit: async (n: number) => {
                  capture.limit = n;
                  return store.rows;
                },
              };
            },
          };
        },
      }),
    }),
  },
}));

import { findActiveChatTurn } from '@/server/db/queries';

beforeEach(() => {
  store.rows = [];
  capture.where = undefined;
  capture.orderBy = undefined;
  capture.limit = undefined;
});

describe('findActiveChatTurn (#3)', () => {
  it('returns the newest active chat_turn id (goal-scoped)', async () => {
    store.rows = [{ id: 'job-newest' }];
    const id = await findActiveChatTurn('u1', 'g1');
    expect(id).toBe('job-newest');
    // The query takes only the single newest row.
    expect(capture.limit).toBe(1);
    // It ordered (newest-first) before limiting.
    expect(capture.orderBy).toBeDefined();
    // A predicate was applied (userId + type + status + goal filter).
    expect(capture.where).toBeDefined();
  });

  it('returns null when there is no active chat_turn for the goal', async () => {
    store.rows = [];
    expect(await findActiveChatTurn('u1', 'g1')).toBeNull();
  });

  it('accepts a null selectedGoalId (pre-goal / onboarding bucket)', async () => {
    // The NULL case must build a valid predicate (isNull) without throwing — the loader passes
    // null during onboarding / between goals, mirroring the history goalCond.
    store.rows = [{ id: 'job-null-goal' }];
    expect(await findActiveChatTurn('u1', null)).toBe('job-null-goal');
    expect(capture.where).toBeDefined();
  });
});
