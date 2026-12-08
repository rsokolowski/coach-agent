import { describe, it, expect, vi, beforeEach } from 'vitest';

const inserts: unknown[] = [];
const updates: unknown[] = [];

vi.mock('@/server/db/client', () => {
  const db = {
    insert: () => ({
      values: (v: unknown) => ({
        onConflictDoUpdate: ({ set }: { set: unknown }) => {
          inserts.push({ insertValues: v, set });
          return Promise.resolve();
        },
      }),
    }),
    select: () => ({
      from: () => ({ where: () => ({ limit: () => Promise.resolve([{ data: { notes: 'old', basics: { age: 30 } } }]) }) }),
    }),
    update: () => ({
      set: (v: unknown) => ({
        where: () => {
          updates.push(v);
          return Promise.resolve();
        },
      }),
    }),
  };
  return { db };
});

beforeEach(() => {
  inserts.length = 0;
  updates.length = 0;
});

import { updateUserProfileTool, updateGoalProfileTool } from '@/server/agent/tools/profile';

describe('update_user_profile', () => {
  it('rejects an empty patch', async () => {
    await expect(
      updateUserProfileTool.execute({}, { userId: 'u1', invocationContext: 'chat' }),
    ).rejects.toThrow();
  });

  it('merges basics field-by-field and replaces notes wholesale', async () => {
    await updateUserProfileTool.execute(
      { basics: { weight_kg: 76 }, notes: 'new notes' },
      { userId: 'u1', invocationContext: 'chat' },
    );
    expect(inserts.length).toBe(1);
    const { set } = inserts[0] as { set: { data: unknown } };
    expect(set.data).toEqual({ basics: { age: 30, weight_kg: 76 }, notes: 'new notes' });
  });

  it('rejects unknown top-level keys', async () => {
    await expect(
      updateUserProfileTool.execute({ unknown: 'x' }, { userId: 'u1', invocationContext: 'chat' }),
    ).rejects.toThrow();
  });

  // F7: the model sends null for unknown age/sex. The patch is accepted, and the merge treats
  // null as "unknown" — it must NOT overwrite the existing known age (30, from the select mock).
  it('accepts null age/sex and does not overwrite existing known basics', async () => {
    await updateUserProfileTool.execute(
      { basics: { age: null, sex: null, weight_kg: 80 } },
      { userId: 'u1', invocationContext: 'chat' },
    );
    expect(inserts.length).toBe(1);
    const { set } = inserts[0] as { set: { data: { basics: Record<string, unknown> } } };
    // existing age:30 preserved (null didn't clobber it); null fields never written
    expect(set.data.basics).toEqual({ age: 30, weight_kg: 80 });
    expect('sex' in set.data.basics).toBe(false);
  });

  // F6: a stray {patch:{…}} wrapper is unwrapped before validation, not rejected.
  it('unwraps a stray {patch:{…}} envelope on update_user_profile', async () => {
    await updateUserProfileTool.execute(
      { patch: { basics: { weight_kg: 81 } } },
      { userId: 'u1', invocationContext: 'chat' },
    );
    expect(inserts.length).toBe(1);
    const { set } = inserts[0] as { set: { data: { basics: Record<string, unknown> } } };
    expect(set.data.basics).toMatchObject({ age: 30, weight_kg: 81 });
  });
});

describe('update_goal_profile', () => {
  it('fails when no active goal in context', async () => {
    await expect(
      updateGoalProfileTool.execute({ statement: 'X' }, { userId: 'u1', invocationContext: 'chat' }),
    ).rejects.toThrow(/active goal/);
  });

  it('updates goal profile when activeGoalId is present', async () => {
    await updateGoalProfileTool.execute(
      { statement: 'New' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(inserts.length).toBe(1);
  });

  it('sets the outcome progress line while preserving existing fields', async () => {
    await updateGoalProfileTool.execute(
      { outcome: 'Dwa podciągnięcia z pełnego zwisu' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(inserts.length).toBe(1);
    const { set } = inserts[0] as { set: { data: Record<string, unknown> } };
    // patching only `outcome` must not drop pre-existing keys (merge-preservation)
    expect(set.data).toMatchObject({ notes: 'old', basics: { age: 30 } });
    expect(set.data.outcome).toBe('Dwa podciągnięcia z pełnego zwisu');
  });

  // F6: a stray {patch:{statement:…}} wrapper is unwrapped before validation, not rejected.
  it('unwraps a stray {patch:{statement:…}} envelope on update_goal_profile', async () => {
    await updateGoalProfileTool.execute(
      { patch: { statement: 'Cel po korekcie' } },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(inserts.length).toBe(1);
    const { set } = inserts[0] as { set: { data: Record<string, unknown> } };
    expect(set.data.statement).toBe('Cel po korekcie');
  });
});
