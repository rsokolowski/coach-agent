import { describe, it, expect, vi, beforeEach } from 'vitest';

// C3: the ack's atomic enqueue + the active-close_day busy check. We model the DB with an
// in-memory store:
//   - jobs: an array of { type, status, userId, id }. The chat_turn-only partial unique index
//     (agent_jobs_one_active_per_user) is enforced in the mock by rejecting a 2nd active
//     chat_turn for the same user with a pg-shaped { code: '23505' } error.
//   - messages: rows inserted in the user-row insert.
// db.transaction(cb) runs cb against a tx that shares the same store, and on a throw it
// "rolls back" by reverting both arrays to a snapshot taken at entry (so a failed insert
// leaves nothing committed).
const { store } = vi.hoisted(() => ({
  store: { jobs: [] as Record<string, unknown>[], messages: [] as Record<string, unknown>[] },
}));

let jobSeq = 0;

// When true, the simulated unique violation is WRAPPED in a drizzle-style outer error
// (the real driver error on `.cause`) — exercises the cause-chain walk in isUniqueViolation.
let wrapViolation = false;

function makeTx() {
  return {
    insert: (table: unknown) => ({
      values: (v: Record<string, unknown>) => {
        // Discriminate by the table object identity. We can't import the schema here without
        // a cycle in the mock, so discriminate by the presence of the `type` field (jobs) vs
        // `role` (messages).
        if ('type' in v && (v.type === 'chat_turn' || v.type === 'close_day')) {
          // Enforce the chat_turn-only partial unique index.
          if (v.type === 'chat_turn') {
            const active = store.jobs.some(
              (j) =>
                j.userId === v.userId &&
                j.type === 'chat_turn' &&
                (j.status === 'pending' || j.status === 'running'),
            );
            if (active) {
              const pgErr = new Error('duplicate key value violates unique constraint') as Error & {
                code: string;
              };
              pgErr.code = '23505';
              // Either the raw driver error, or a drizzle-style wrapper carrying it on `.cause`.
              const err = wrapViolation
                ? Object.assign(new Error('Failed query'), { cause: pgErr })
                : pgErr;
              return {
                returning: async () => {
                  throw err;
                },
              };
            }
          }
          const id = `job-${++jobSeq}`;
          const row = { ...v, id };
          store.jobs.push(row);
          return { returning: async () => [{ id }] };
        }
        // message insert
        store.messages.push(v);
        return Promise.resolve();
      },
    }),
    update: () => ({ set: () => ({ where: async () => {} }) }),
  };
}

vi.mock('@/server/db/client', () => ({
  db: {
    transaction: async (cb: (tx: ReturnType<typeof makeTx>) => Promise<unknown>) => {
      const snapshot = {
        jobs: store.jobs.slice(),
        messages: store.messages.slice(),
      };
      try {
        return await cb(makeTx());
      } catch (err) {
        // Roll back: revert to the entry snapshot (nothing committed on a throw).
        store.jobs = snapshot.jobs;
        store.messages = snapshot.messages;
        throw err;
      }
    },
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => store.jobs.filter((j) => j.type === 'close_day'),
        }),
      }),
    }),
  },
}));

import {
  enqueueChatTurnWithUserMessage,
  ChatTurnForkConflictError,
  hasActiveCloseDayJob,
} from '@/server/db/queries';

beforeEach(() => {
  store.jobs = [];
  store.messages = [];
  jobSeq = 0;
  wrapViolation = false;
});

describe('enqueueChatTurnWithUserMessage (C3)', () => {
  it('atomically inserts a chat_turn job + a user row stamped with turn_id = job id, same goalId', async () => {
    const turnId = await enqueueChatTurnWithUserMessage({
      userId: 'u1',
      goalId: 'g1',
      payload: { role: 'chat', message: 'cześć', goalId: 'g1' },
      userContent: 'cześć',
      userMetadata: null,
    });
    expect(turnId).toBe('job-1');

    expect(store.jobs).toHaveLength(1);
    expect(store.jobs[0]).toMatchObject({ type: 'chat_turn', status: 'pending', userId: 'u1', goalId: 'g1' });

    expect(store.messages).toHaveLength(1);
    const userRow = store.messages[0]!;
    // CONTRACT C3: user row stamped with turn_id = the new job id, and the SAME goalId as the
    // payload (the start-of-turn selected goal).
    expect(userRow).toMatchObject({
      userId: 'u1',
      role: 'user',
      content: 'cześć',
      goalId: 'g1',
      turnId,
    });
  });

  it('a concurrent 2nd active chat_turn fails the unique index → ChatTurnForkConflictError, nothing committed', async () => {
    // First turn lands (status pending → active).
    await enqueueChatTurnWithUserMessage({
      userId: 'u1',
      goalId: 'g1',
      payload: {},
      userContent: 'pierwsza',
      userMetadata: null,
    });
    expect(store.jobs).toHaveLength(1);
    expect(store.messages).toHaveLength(1);

    // Second concurrent turn for the same user hits the partial unique index.
    await expect(
      enqueueChatTurnWithUserMessage({
        userId: 'u1',
        goalId: 'g1',
        payload: {},
        userContent: 'druga',
        userMetadata: null,
      }),
    ).rejects.toBeInstanceOf(ChatTurnForkConflictError);

    // Rolled back: no second job, no second user row committed.
    expect(store.jobs).toHaveLength(1);
    expect(store.messages).toHaveLength(1);
  });

  it('maps a DRIZZLE-WRAPPED unique violation (code on .cause) to ChatTurnForkConflictError', async () => {
    // node-postgres surfaces 23505 on the top-level error, but drizzle wraps the driver error
    // with the real one on `.cause`. The walk must still classify it as a fork conflict (else
    // a concurrent 2nd chat 500s instead of 409 busy).
    wrapViolation = true;
    await enqueueChatTurnWithUserMessage({
      userId: 'u1',
      goalId: 'g1',
      payload: {},
      userContent: 'pierwsza',
      userMetadata: null,
    });
    await expect(
      enqueueChatTurnWithUserMessage({
        userId: 'u1',
        goalId: 'g1',
        payload: {},
        userContent: 'druga',
        userMetadata: null,
      }),
    ).rejects.toBeInstanceOf(ChatTurnForkConflictError);
  });

  it('persists userMetadata on the user row when present', async () => {
    await enqueueChatTurnWithUserMessage({
      userId: 'u1',
      goalId: 'g1',
      payload: {},
      userContent: 'foto',
      userMetadata: { photos: [{ id: 'p1', mime: 'image/jpeg' }] },
    });
    expect(store.messages[0]!.metadata).toEqual({ photos: [{ id: 'p1', mime: 'image/jpeg' }] });
  });

  it('writes goalId=null on both rows when there is no selected goal', async () => {
    await enqueueChatTurnWithUserMessage({
      userId: 'u1',
      goalId: null,
      payload: { goalId: null },
      userContent: 'onboarding',
      userMetadata: null,
    });
    expect(store.jobs[0]!.goalId).toBeNull();
    expect(store.messages[0]!.goalId).toBeNull();
  });
});

describe('hasActiveCloseDayJob (C3 gate b)', () => {
  it('true when an active close_day job exists for the user', async () => {
    store.jobs.push({ type: 'close_day', status: 'running', userId: 'u1', id: 'cd-1' });
    expect(await hasActiveCloseDayJob('u1')).toBe(true);
  });

  it('false when there is no active close_day job', async () => {
    expect(await hasActiveCloseDayJob('u1')).toBe(false);
  });
});
