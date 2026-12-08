import { describe, it, expect, vi, beforeEach } from 'vitest';

const whereCalls: unknown[] = [];
const orderByCalls: unknown[][] = [];
const eqCalls: Array<[unknown, unknown]> = [];
const andCalls: unknown[][] = [];
const gteCalls: Array<[unknown, unknown]> = [];
const lteCalls: Array<[unknown, unknown]> = [];

vi.mock('@/server/db/client', () => {
  const orderBy = vi.fn((...args: unknown[]) => {
    orderByCalls.push(args);
    return Promise.resolve([]);
  });
  const where = vi.fn((cond: unknown) => {
    whereCalls.push(cond);
    return { orderBy };
  });
  const from = vi.fn(() => ({ where }));
  return {
    db: { select: vi.fn(() => ({ from })) },
  };
});

vi.mock('drizzle-orm', async () => {
  const actual = await vi.importActual<typeof import('drizzle-orm')>('drizzle-orm');
  return {
    ...actual,
    eq: vi.fn((col: unknown, val: unknown) => {
      eqCalls.push([col, val]);
      return { __op: 'eq', col, val };
    }),
    and: vi.fn((...conds: unknown[]) => {
      andCalls.push(conds);
      return { __op: 'and', conds };
    }),
    gte: vi.fn((col: unknown, val: unknown) => {
      gteCalls.push([col, val]);
      return { __op: 'gte', col, val };
    }),
    lte: vi.fn((col: unknown, val: unknown) => {
      lteCalls.push([col, val]);
      return { __op: 'lte', col, val };
    }),
  };
});

import { listPlanItemsForDay, listPlanItemsInRange } from '@/server/db/queries';
import { planItems } from '@/server/db/schema';

beforeEach(() => {
  whereCalls.length = 0;
  orderByCalls.length = 0;
  eqCalls.length = 0;
  andCalls.length = 0;
  gteCalls.length = 0;
  lteCalls.length = 0;
});

describe('listPlanItemsForDay', () => {
  it('queries plan_items filtered by both goalId and plannedDate', async () => {
    await listPlanItemsForDay('g1', '2026-05-22');

    // where() invoked exactly once with the combined predicate
    expect(whereCalls.length).toBe(1);

    // both eq() filters applied: goalId AND plannedDate. This is the cross-tenant
    // leak guard — removing either filter from the helper would drop a call here.
    expect(eqCalls).toEqual(
      expect.arrayContaining([
        [planItems.goalId, 'g1'],
        [planItems.plannedDate, '2026-05-22'],
      ]),
    );
    expect(eqCalls.length).toBe(2);

    // those two eq() results are the conditions passed to and()
    expect(andCalls.length).toBe(1);
    expect(andCalls[0]).toHaveLength(2);

    // ordered by plannedDate (one item per day; ordering is trivial but explicit)
    expect(orderByCalls.length).toBe(1);
    expect(orderByCalls[0]).toEqual([planItems.plannedDate]);
  });

  it('passes a different goalId/date pair through to the filter', async () => {
    await listPlanItemsForDay('other-goal', '2099-01-01');
    expect(eqCalls).toEqual(
      expect.arrayContaining([
        [planItems.goalId, 'other-goal'],
        [planItems.plannedDate, '2099-01-01'],
      ]),
    );
  });
});

describe('listPlanItemsInRange', () => {
  it('filters by goalId and an inclusive [from, to] date range, ordered by date', async () => {
    await listPlanItemsInRange('g1', '2026-06-12', '2026-06-14');

    expect(whereCalls.length).toBe(1);
    expect(eqCalls).toEqual(expect.arrayContaining([[planItems.goalId, 'g1']]));
    expect(gteCalls).toEqual(expect.arrayContaining([[planItems.plannedDate, '2026-06-12']]));
    expect(lteCalls).toEqual(expect.arrayContaining([[planItems.plannedDate, '2026-06-14']]));
    // goalId + from + to → three conditions ANDed
    expect(andCalls.length).toBe(1);
    expect(andCalls[0]).toHaveLength(3);
    expect(orderByCalls[0]).toEqual([planItems.plannedDate]);
  });
});
