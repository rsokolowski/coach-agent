// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const dbCalls: { kind: string; args?: unknown }[] = [];
let selectResult: unknown[] = [{ completedAt: null }];

vi.mock('@/server/db/client', () => ({
  db: {
    update: () => ({
      set: (v: unknown) => ({
        where: () => {
          dbCalls.push({ kind: 'update', args: v });
          return Promise.resolve();
        },
      }),
    }),
    select: () => ({ from: () => ({ where: () => ({ limit: () => Promise.resolve(selectResult) }) }) }),
  },
}));

import { completeGoalTool } from '@/server/agent/tools/complete-goal';

beforeEach(() => {
  dbCalls.length = 0;
  selectResult = [{ completedAt: null }];
});

describe('complete_goal tool', () => {
  it('throws without an active goal', async () => {
    await expect(
      completeGoalTool.execute({}, { userId: 'u1', invocationContext: 'chat' }),
    ).rejects.toThrow();
  });

  it('sets completed_at and leaves status alone', async () => {
    const r = await completeGoalTool.execute(
      { note: 'OAC done' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day' },
    );
    expect(r).toMatchObject({ ok: true });
    const upd = dbCalls.find((c) => c.kind === 'update');
    expect(upd?.args).toMatchObject({ completedAt: expect.any(Date) });
    expect((upd?.args as Record<string, unknown>).status).toBeUndefined();
  });

  it('is a no-op when the goal is already completed (idempotent)', async () => {
    selectResult = [{ completedAt: new Date('2026-01-01T00:00:00Z') }];
    const r = await completeGoalTool.execute(
      {},
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ ok: true, already: true });
    expect(dbCalls.find((c) => c.kind === 'update')).toBeUndefined();
  });
});
