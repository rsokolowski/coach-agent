// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const dbCalls: { kind: string; args?: unknown }[] = [];
vi.mock('@/server/db/client', () => {
  const db = {
    update: () => ({ set: (v: unknown) => ({ where: () => { dbCalls.push({ kind: 'update', args: v }); return Promise.resolve(); } }) }),
    delete: () => ({ where: () => { dbCalls.push({ kind: 'delete' }); return Promise.resolve(); } }),
    insert: () => ({
      values: (v: unknown) => ({
        onConflictDoUpdate: () => { dbCalls.push({ kind: 'upsert', args: v }); return Promise.resolve(); },
        returning: () => { dbCalls.push({ kind: 'insert', args: v }); return Promise.resolve([{ id: 'g-new-draft' }]); },
      }),
    }),
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(db),
  };
  return { db };
});
vi.mock('@/server/db/queries', () => ({
  getActiveGoal: vi.fn(),
  getGoalById: vi.fn(),
  getSelectedGoal: vi.fn(),
  getDraftGoal: vi.fn(),
  setSelectedGoalId: vi.fn(),
}));

import { getActiveGoal, getGoalById, getSelectedGoal, getDraftGoal } from '@/server/db/queries';
import { switchToGoal, startNewGoalDraft, abandonDraft } from '@/server/goals/state';

beforeEach(() => { dbCalls.length = 0; vi.resetAllMocks(); });

describe('switchToGoal', () => {
  it('pauses the prior active goal then activates the target, both before the pointer upsert', async () => {
    vi.mocked(getGoalById).mockResolvedValue({ id: 'g-target', userId: 'u1', status: 'paused' } as never);
    vi.mocked(getSelectedGoal).mockResolvedValue({ id: 'g-active', status: 'active' } as never);
    vi.mocked(getActiveGoal).mockResolvedValue({ id: 'g-active', status: 'active' } as never);
    await switchToGoal('u1', 'g-target');

    // Exactly two updates: pause the prior active goal, then activate the target.
    const updates = dbCalls.filter((c) => c.kind === 'update');
    expect(updates).toHaveLength(2);
    expect(updates[0]!.args).toEqual({ status: 'paused' }); // prior active demoted first
    expect(updates[1]!.args).toMatchObject({ status: 'active' }); // target promoted second
    expect(updates[1]!.args).toHaveProperty('lastActivityAt'); // and its activity bumped

    // Both demotion + promotion must land before the pointer upsert — guards the
    // goals_one_active_per_user invariant against a future reorder/drop.
    const kinds = dbCalls.map((c) => c.kind);
    const upsertIdx = kinds.indexOf('upsert');
    const updateIdxs = kinds.flatMap((k, i) => (k === 'update' ? [i] : []));
    expect(upsertIdx).toBeGreaterThanOrEqual(0);
    expect(Math.max(...updateIdxs)).toBeLessThan(upsertIdx);
  });

  it('abandons a selected draft (deletes it + its chat) before switching', async () => {
    vi.mocked(getGoalById).mockResolvedValue({ id: 'g-target', userId: 'u1', status: 'paused' } as never);
    vi.mocked(getSelectedGoal).mockResolvedValue({ id: 'g-draft', status: 'draft' } as never);
    vi.mocked(getActiveGoal).mockResolvedValue(null as never);
    await switchToGoal('u1', 'g-target');
    // Two deletes: the draft's chat messages AND the draft goal row.
    expect(dbCalls.filter((c) => c.kind === 'delete')).toHaveLength(2);
  });

  it('rejects switching to a goal the user does not own', async () => {
    vi.mocked(getGoalById).mockResolvedValue(null as never);
    await expect(switchToGoal('u1', 'nope')).rejects.toThrow();
  });

  it('rejects switching to a draft target without running any db mutation', async () => {
    vi.mocked(getGoalById).mockResolvedValue({ id: 'g-target', userId: 'u1', status: 'draft' } as never);
    vi.mocked(getSelectedGoal).mockResolvedValue(null as never);
    vi.mocked(getActiveGoal).mockResolvedValue(null as never);
    await expect(switchToGoal('u1', 'g-target')).rejects.toThrow();
    expect(dbCalls).toHaveLength(0); // guard fires before the transaction opens
  });
});

describe('startNewGoalDraft', () => {
  it('creates a draft and points the pointer at it when none exists', async () => {
    vi.mocked(getDraftGoal).mockResolvedValue(null as never);
    const r = await startNewGoalDraft('u1');
    expect(r.goalId).toBeTruthy();
    expect(dbCalls.some((c) => c.kind === 'insert' || c.kind === 'upsert')).toBe(true);
  });

  it('is a no-op when a draft already exists (returns it, no second goal row)', async () => {
    vi.mocked(getDraftGoal).mockResolvedValue({ id: 'g-existing-draft', status: 'draft' } as never);
    const r = await startNewGoalDraft('u1');
    expect(r.goalId).toBe('g-existing-draft');
    // No new goals row is inserted — only the pointer is re-pointed via setSelectedGoalId (mocked).
    expect(dbCalls.some((c) => c.kind === 'insert')).toBe(false);
  });
});

describe('abandonDraft', () => {
  it('deletes the draft + its chat then repoints the pointer at the active goal', async () => {
    vi.mocked(getSelectedGoal).mockResolvedValue({ id: 'g-draft', status: 'draft' } as never);
    vi.mocked(getActiveGoal).mockResolvedValue({ id: 'g-active', status: 'active' } as never);
    await abandonDraft('u1');
    // Two deletes: the draft's chat messages AND the draft goal row.
    expect(dbCalls.filter((c) => c.kind === 'delete')).toHaveLength(2);
    // Pointer repointed at the active goal (or null) via an upsert.
    const upsert = dbCalls.find((c) => c.kind === 'upsert');
    expect(upsert?.args).toMatchObject({ selectedGoalId: 'g-active' });
  });

  it('repoints the pointer to null when there is no active goal', async () => {
    vi.mocked(getSelectedGoal).mockResolvedValue({ id: 'g-draft', status: 'draft' } as never);
    vi.mocked(getActiveGoal).mockResolvedValue(null as never);
    await abandonDraft('u1');
    expect(dbCalls.filter((c) => c.kind === 'delete')).toHaveLength(2);
    const upsert = dbCalls.find((c) => c.kind === 'upsert');
    expect(upsert?.args).toMatchObject({ selectedGoalId: null });
  });

  it('is a no-op when the selected goal is not a draft', async () => {
    vi.mocked(getSelectedGoal).mockResolvedValue({ id: 'g-active', status: 'active' } as never);
    await abandonDraft('u1');
    expect(dbCalls).toHaveLength(0); // no delete, no repoint
  });

  it('is a no-op when there is no selected goal', async () => {
    vi.mocked(getSelectedGoal).mockResolvedValue(null as never);
    await abandonDraft('u1');
    expect(dbCalls).toHaveLength(0);
  });
});
