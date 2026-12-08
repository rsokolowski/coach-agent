import { describe, it, expect, vi, beforeEach } from 'vitest';
import { planItems } from '@/server/db/schema';

const { selectRows, updateCalls } = vi.hoisted(() => ({
  selectRows: { current: [] as unknown[] },
  updateCalls: [] as Array<Record<string, unknown>>,
}));

// Partially mock drizzle so eq/and become inspectable predicate tokens. This makes
// the resolver's select PREDICATE-AWARE: the row only comes back when resolvePlanItem
// actually queries the right column with the right value. A wrong-column regression
// (e.g. resolving a YYYY-MM-DD date against `id` instead of `plannedDate`) returns no
// row, so the resolution test fails instead of silently passing on the ignored mock.
type EqToken = { __pred: 'eq'; col: unknown; val: unknown };
type AndToken = { __pred: 'and'; conds: unknown[] };
vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return {
    ...actual,
    eq: (col: unknown, val: unknown): EqToken => ({ __pred: 'eq', col, val }),
    and: (...conds: unknown[]): AndToken => ({ __pred: 'and', conds }),
  };
});

// Map each eq column reference back to the row field by identity; unknown columns /
// predicates fail closed so an unexpected branch never accidentally matches.
function matches(pred: unknown, row: Record<string, unknown>): boolean {
  const t = pred as EqToken | AndToken | undefined;
  if (!t || typeof t !== 'object') return false;
  if (t.__pred === 'and') return t.conds.every((c) => matches(c, row));
  if (t.__pred === 'eq') {
    const field =
      t.col === planItems.id ? 'id' :
      t.col === planItems.plannedDate ? 'plannedDate' :
      t.col === planItems.goalId ? 'goalId' :
      undefined;
    if (field === undefined) return false;
    return row[field] === t.val;
  }
  return false;
}

vi.mock('@/server/db/client', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (pred: unknown) => ({
          limit: () =>
            Promise.resolve(
              selectRows.current.filter((r) => matches(pred, r as Record<string, unknown>)),
            ),
        }),
      }),
    }),
    update: () => ({
      set: (vals: Record<string, unknown>) => ({
        where: () => {
          updateCalls.push(vals);
          return Promise.resolve();
        },
      }),
    }),
  },
}));

import { updatePastSessionTool } from '@/server/agent/tools/update-past-session';
import type { ToolContext } from '@/server/agent/types';

const UUID = '11111111-2222-4333-8444-555555555555';
const ctx = (over?: Partial<ToolContext>): ToolContext => ({
  userId: 'u1',
  activeGoalId: 'g1',
  invocationContext: 'close_day',
  ...over,
});

const baseItem = {
  id: UUID,
  goalId: 'g1',
  status: 'done',
  plannedDate: '2026-06-11',
  completedAt: new Date('2026-06-11T18:00:00Z'),
};

const MINIMAL_ACTUAL = {
  blocks: [{ name: 'A', exercises: [{ exercise_name: 'podciąganie', sets: [{ reps: 3 }] }] }],
};

beforeEach(() => {
  selectRows.current = [baseItem];
  updateCalls.length = 0;
});

describe('update_past_session', () => {
  it('marks an item skipped and clears actual when none is provided', async () => {
    const res = await updatePastSessionTool.execute({ id: UUID, status: 'skipped' }, ctx());
    expect(res).toEqual({ ok: true });
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]).toMatchObject({ status: 'skipped', actual: null, completedAt: null });
  });

  it('replaces actual when provided', async () => {
    await updatePastSessionTool.execute(
      { id: UUID, status: 'done', actual: MINIMAL_ACTUAL },
      ctx(),
    );
    expect(updateCalls[0]).toMatchObject({ status: 'done', actual: MINIMAL_ACTUAL });
  });

  it('coerces numeric-string set fields in the actual payload to numbers', async () => {
    await updatePastSessionTool.execute(
      {
        id: UUID,
        status: 'done',
        actual: {
          blocks: [{ name: 'A', exercises: [{ exercise_name: 'podciąganie', sets: [{ reps: '3', weight_kg: '20' }] }] }],
          duration_min: '45',
        },
      },
      ctx(),
    );
    const stored = updateCalls[0]!.actual as {
      blocks: { exercises: { sets: { reps: number; weight_kg: number }[] }[] }[];
      duration_min: number;
    };
    expect(stored.blocks[0]!.exercises[0]!.sets[0]).toMatchObject({ reps: 3, weight_kg: 20 });
    expect(stored.duration_min).toBe(45);
  });

  it('keeps existing actual on done without an actual payload', async () => {
    await updatePastSessionTool.execute({ id: UUID, status: 'done' }, ctx());
    expect(updateCalls[0]).not.toHaveProperty('actual');
  });

  it('reconciles a past never-logged item to done, stamping completedAt from its planned day', async () => {
    selectRows.current = [
      { ...baseItem, status: 'planned', completedAt: null, plannedDate: '2026-06-10' },
    ];
    await updatePastSessionTool.execute(
      { id: UUID, status: 'done', actual: MINIMAL_ACTUAL },
      ctx(),
    );
    expect(updateCalls[0]).toMatchObject({ status: 'done', actual: MINIMAL_ACTUAL });
    expect(updateCalls[0]!.completedAt).toEqual(new Date('2026-06-10T12:00:00Z'));
  });

  it('rejects a future-dated item', async () => {
    selectRows.current = [{ ...baseItem, plannedDate: '2999-01-01', status: 'planned' }];
    await expect(
      updatePastSessionTool.execute({ id: UUID, status: 'skipped' }, ctx()),
    ).rejects.toThrow(/future/);
  });

  it("rejects another goal's item", async () => {
    selectRows.current = [{ ...baseItem, goalId: 'other' }];
    await expect(
      updatePastSessionTool.execute({ id: UUID, status: 'skipped' }, ctx()),
    ).rejects.toThrow(/not found/);
  });

  it('rejects invalid actual payloads', async () => {
    await expect(
      updatePastSessionTool.execute({ id: UUID, status: 'done', actual: { blocks: [] } }, ctx()),
    ).rejects.toThrow();
  });

  it('rejects exercises passed as bare numbers (the prod failure shape)', async () => {
    await expect(
      updatePastSessionTool.execute(
        { id: UUID, status: 'done', actual: { blocks: [{ name: 'A', exercises: [13] }] } },
        ctx(),
      ),
    ).rejects.toThrow();
  });

  it('declares a structured actual schema so the model can produce the right shape', () => {
    const params = updatePastSessionTool.parameters as {
      properties: { actual: { properties?: Record<string, unknown> } };
    };
    const actual = params.properties.actual;
    // Regression guard: a bare propertyless Type.OBJECT gave the model no structure
    // and it guessed `exercises: [<number>]` repeatedly (see git blame / audit 311-315).
    expect(actual.properties).toBeDefined();
    expect(actual.properties).toHaveProperty('blocks');
  });

  it("rejects reconciling today's item from chat (session may still be in progress)", async () => {
    const todayIso = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Warsaw',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    selectRows.current = [{ ...baseItem, plannedDate: todayIso, status: 'planned' }];
    await expect(
      updatePastSessionTool.execute(
        { id: UUID, status: 'done', actual: MINIMAL_ACTUAL },
        ctx({ invocationContext: 'chat' }),
      ),
    ).rejects.toThrow(/today/);
  });

  // The decoy on another date + the predicate-aware mock prove the resolver queried
  // `plannedDate`: a wrong-column regression resolving '2026-06-11' against `id` would
  // match neither row (both ids are uuids) and throw not-found, failing this test.
  it('resolves the item by a YYYY-MM-DD date', async () => {
    selectRows.current = [
      { ...baseItem, id: '99999999-2222-4333-8444-555555555555', plannedDate: '2026-06-10', status: 'done' },
      { ...baseItem, plannedDate: '2026-06-11', status: 'done' },
    ];
    const res = await updatePastSessionTool.execute(
      { id: '2026-06-11', status: 'done', actual: MINIMAL_ACTUAL },
      ctx(),
    );
    expect(res).toEqual({ ok: true });
    expect(updateCalls[0]).toMatchObject({ status: 'done', actual: MINIMAL_ACTUAL });
  });

  it('rejects an id that is neither a uuid nor a date', async () => {
    await expect(
      updatePastSessionTool.execute({ id: 'not-an-id', status: 'skipped' }, ctx()),
    ).rejects.toThrow();
  });

  // A weekday spec now resolves FORWARD (its next occurrence ≥ today) via the shared
  // resolver — so for a past-session tool it always points at a FUTURE day, which
  // update_past_session rejects (a past session must be addressed by uuid or its concrete
  // YYYY-MM-DD date). From Sat 2026-06-20 'śr' resolves to 2026-06-24; a matching row there
  // proves the resolver hit the forward weekday date, and the future-guard then rejects it.
  it('rejects a weekday spec because it resolves forward to a future day', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-20T10:00:00Z')); // real "today" = Sat 2026-06-20 (Warsaw)
    try {
      selectRows.current = [
        { ...baseItem, plannedDate: '2026-06-24', status: 'planned', completedAt: null },
      ];
      await expect(
        updatePastSessionTool.execute(
          { id: 'śr', status: 'done', actual: MINIMAL_ACTUAL },
          ctx({ now: new Date('2026-06-20T10:00:00Z') }),
        ),
      ).rejects.toThrow(/future/i);
      expect(updateCalls).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows close_day to reconcile today's item", async () => {
    const todayIso = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Warsaw',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    selectRows.current = [{ ...baseItem, plannedDate: todayIso, status: 'planned', completedAt: null }];
    const res = await updatePastSessionTool.execute(
      { id: UUID, status: 'done', actual: MINIMAL_ACTUAL },
      ctx({ invocationContext: 'close_day' }),
    );
    expect(res).toEqual({ ok: true });
    expect(updateCalls).toHaveLength(1);
  });
});
