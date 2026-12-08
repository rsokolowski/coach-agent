import { describe, it, expect, vi, beforeEach } from 'vitest';

const dbCalls: { kind: string; args: unknown }[] = [];

vi.mock('@/server/db/client', () => {
  const db = {
    insert: () => ({
      values: (v: unknown) => {
        dbCalls.push({ kind: 'insert', args: v });
        const chain = {
          returning: () => Promise.resolve([{ id: 'goal-new' }]),
          onConflictDoUpdate: () => Promise.resolve(),
        };
        return chain;
      },
    }),
    update: () => ({
      set: (v: unknown) => ({
        where: () => {
          dbCalls.push({ kind: 'update', args: v });
          return Promise.resolve();
        },
      }),
    }),
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(db),
  };
  return { db };
});

vi.mock('@/server/db/queries', () => ({
  getDraftGoal: vi.fn(),
  getActiveGoal: vi.fn(),
  setSelectedGoalId: vi.fn(),
}));

import { getDraftGoal, getActiveGoal } from '@/server/db/queries';
import { createGoalTool } from '@/server/agent/tools/goal';

beforeEach(() => {
  dbCalls.length = 0;
  vi.mocked(getDraftGoal).mockReset();
  vi.mocked(getActiveGoal).mockReset();
});

describe('create_goal', () => {
  it('requires a name', async () => {
    await expect(createGoalTool.execute({}, { userId: 'u1', invocationContext: 'chat' })).rejects.toThrow();
  });

  it('refuses when there is no draft to establish', async () => {
    vi.mocked(getDraftGoal).mockResolvedValueOnce(null);
    const r = await createGoalTool.execute({ name: 'X' }, { userId: 'u1', invocationContext: 'chat' });
    expect(r).toMatchObject({ error: expect.stringContaining('draft') });
    expect(dbCalls).toHaveLength(0);
  });

  it('promotes the draft to active, seeds profile+workbook, no chat-adoption update', async () => {
    vi.mocked(getDraftGoal).mockResolvedValueOnce({ id: 'g-draft', status: 'draft' } as never);
    vi.mocked(getActiveGoal).mockResolvedValueOnce(null);
    const r = await createGoalTool.execute(
      { name: 'OAC w 9 mies', statement: 'Podciągnięcie na jednej ręce', target_date: '2027-02-21' },
      { userId: 'u1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ ok: true, goal_id: 'g-draft' });
    const kinds = dbCalls.map((c) => c.kind);
    // update draft→active, insert goal_profile, insert goal_workbook, upsert user_state pointer.
    // NO chat backfill update — chat already lives on the draft id.
    expect(kinds).toEqual(['update', 'insert', 'insert', 'insert']);
  });

  it('pauses a prior active goal when establishing', async () => {
    vi.mocked(getDraftGoal).mockResolvedValueOnce({ id: 'g-draft', status: 'draft' } as never);
    vi.mocked(getActiveGoal).mockResolvedValueOnce({ id: 'g-old', status: 'active' } as never);
    await createGoalTool.execute({ name: 'New' }, { userId: 'u1', invocationContext: 'chat' });
    const kinds = dbCalls.map((c) => c.kind);
    expect(kinds[0]).toBe('update'); // pause old
    expect(kinds).toContain('insert'); // seed profile + workbook
  });
});
