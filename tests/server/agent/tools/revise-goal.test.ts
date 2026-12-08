import { describe, it, expect, vi, beforeEach } from 'vitest';

// Record every DB write so assertions can inspect what landed (and in what order).
const dbCalls: { kind: string; table?: string; args?: unknown }[] = [];

// A tiny tagged-name extractor: drizzle table objects don't expose a friendly name to a
// mock, so the tests pass tables through opaque and we key on call ORDER + kind instead.
vi.mock('@/server/db/client', () => {
  const makeTx = () => ({
    update: () => ({
      set: (v: unknown) => ({
        where: () => {
          dbCalls.push({ kind: 'update', args: v });
          return Promise.resolve();
        },
      }),
    }),
    select: () => ({
      from: () => ({
        where: () => ({ limit: () => Promise.resolve([{ data: { statement: 'old', target: { metric: 'm', value: 1 } } }]) }),
      }),
    }),
    insert: () => ({
      values: (v: unknown) => {
        dbCalls.push({ kind: 'insert', args: v });
        return {
          onConflictDoUpdate: () => Promise.resolve(),
        };
      },
    }),
    delete: () => ({
      where: () => {
        dbCalls.push({ kind: 'delete' });
        return Promise.resolve();
      },
    }),
  });
  const db = {
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(makeTx()),
  };
  return { db };
});

vi.mock('@/server/db/queries', () => ({
  getActiveGoal: vi.fn(),
  getDraftGoal: vi.fn(),
  goalHasLoggedTraining: vi.fn(),
}));

import { goalHasLoggedTraining } from '@/server/db/queries';
import { reviseGoalTool } from '@/server/agent/tools/goal';

beforeEach(() => {
  dbCalls.length = 0;
  vi.mocked(goalHasLoggedTraining).mockReset();
});

describe('revise_goal', () => {
  it('errors when there is no active goal', async () => {
    const r = await reviseGoalTool.execute(
      { name: 'X' },
      { userId: 'u1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ error: expect.stringContaining('no active goal') });
    expect(dbCalls).toHaveLength(0);
    expect(goalHasLoggedTraining).not.toHaveBeenCalled();
  });

  it('requires at least one field', async () => {
    await expect(
      reviseGoalTool.execute({}, { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' }),
    ).rejects.toThrow();
  });

  it('refuses a goal with logged training, leaving it completely unchanged', async () => {
    vi.mocked(goalHasLoggedTraining).mockResolvedValueOnce(true);
    const r = await reviseGoalTool.execute(
      { name: 'Nowy kierunek', rebuild_plan: true },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ error: expect.stringContaining('Nowy cel') });
    // Nothing landed: no update, no delete, no profile upsert. Auditing is the loop's
    // job (loop.ts audits every tool call), so the tool itself writes no DB rows here.
    expect(dbCalls).toHaveLength(0);
  });

  it('rewrites a fresh goal in place: name+target_date, merged profile, plan rebuild', async () => {
    vi.mocked(goalHasLoggedTraining).mockResolvedValueOnce(false);
    const r = await reviseGoalTool.execute(
      {
        name: 'OAC w 12 miesięcy',
        statement: 'Podciągnięcie na jednej ręce w rok',
        target: { metric: 'one_arm_pullups', value: 1, deadline: '2027-06-20' },
        target_date: '2027-06-20',
        rebuild_plan: true,
      },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ ok: true, goal_id: 'g1' });

    // goals row renamed + retargeted.
    const update = dbCalls.find((c) => c.kind === 'update');
    expect(update?.args).toMatchObject({ name: 'OAC w 12 miesięcy', targetDate: '2027-06-20' });

    // goal_profile upserted with the merged data (existing target replaced, statement set).
    const profileInsert = dbCalls.find(
      (c) => c.kind === 'insert' && (c.args as { data?: unknown })?.data !== undefined,
    );
    const data = (profileInsert!.args as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({
      statement: 'Podciągnięcie na jednej ręce w rok',
      target: { metric: 'one_arm_pullups', value: 1, deadline: '2027-06-20' },
    });

    // plan wiped for rebuild.
    expect(dbCalls.filter((c) => c.kind === 'delete')).toHaveLength(1);
  });

  it('updates only the provided fields (name-only: no profile upsert, no plan delete)', async () => {
    vi.mocked(goalHasLoggedTraining).mockResolvedValueOnce(false);
    await reviseGoalTool.execute(
      { name: 'Tylko nowa nazwa' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(dbCalls.filter((c) => c.kind === 'update')).toHaveLength(1);
    expect(dbCalls.filter((c) => c.kind === 'delete')).toHaveLength(0);
    // No goal_profile upsert when neither statement nor target was provided.
    expect(dbCalls.filter((c) => c.kind === 'insert' && (c.args as { data?: unknown })?.data !== undefined)).toHaveLength(0);
  });
});
