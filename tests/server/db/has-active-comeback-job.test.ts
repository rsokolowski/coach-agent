import { describe, it, expect, vi, beforeEach } from 'vitest';

// hasActiveComebackJob: fork-prevention for the comeback opener (no DB unique index — the
// opener queues behind chat_turn/close_day via the runner's advisory lock). Mirrors
// hasActiveCloseDayJob: a select of active (pending|running) comeback_turn jobs for the user.
// We model the DB with an in-memory job store and a select chain that applies the same
// type+status predicate the real query encodes.
const { store } = vi.hoisted(() => ({ store: { jobs: [] as Record<string, unknown>[] } }));

vi.mock('@/server/db/client', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () =>
            store.jobs.filter(
              (j) =>
                j.type === 'comeback_turn' &&
                (j.status === 'pending' || j.status === 'running'),
            ),
        }),
      }),
    }),
  },
}));

import { hasActiveComebackJob } from '@/server/db/queries';

beforeEach(() => {
  store.jobs = [];
});

describe('hasActiveComebackJob', () => {
  it('true when a pending comeback_turn exists for the user', async () => {
    store.jobs.push({ type: 'comeback_turn', status: 'pending', userId: 'u1', id: 'cb-1' });
    expect(await hasActiveComebackJob('u1')).toBe(true);
  });

  it('true when a running comeback_turn exists', async () => {
    store.jobs.push({ type: 'comeback_turn', status: 'running', userId: 'u1', id: 'cb-2' });
    expect(await hasActiveComebackJob('u1')).toBe(true);
  });

  it('false when no comeback_turn is active', async () => {
    expect(await hasActiveComebackJob('u1')).toBe(false);
  });

  it('false when only a terminal comeback_turn exists', async () => {
    store.jobs.push({ type: 'comeback_turn', status: 'done', userId: 'u1', id: 'cb-3' });
    expect(await hasActiveComebackJob('u1')).toBe(false);
  });
});
