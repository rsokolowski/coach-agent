import { describe, it, expect, vi, beforeEach } from 'vitest';

const whereCalls: unknown[] = [];
const eqCalls: Array<[unknown, unknown]> = [];
const gtCalls: Array<[unknown, unknown]> = [];
const andCalls: unknown[][] = [];
const canned: { rows: unknown[] } = { rows: [] };

vi.mock('@/server/db/client', () => {
  const where = vi.fn((cond: unknown) => {
    whereCalls.push(cond);
    return Promise.resolve(canned.rows);
  });
  const from = vi.fn(() => ({ where }));
  return { db: { select: vi.fn(() => ({ from })) } };
});

vi.mock('drizzle-orm', async () => {
  const actual = await vi.importActual<typeof import('drizzle-orm')>('drizzle-orm');
  return {
    ...actual,
    eq: vi.fn((col: unknown, val: unknown) => {
      eqCalls.push([col, val]);
      return { __op: 'eq', col, val };
    }),
    gt: vi.fn((col: unknown, val: unknown) => {
      gtCalls.push([col, val]);
      return { __op: 'gt', col, val };
    }),
    and: vi.fn((...conds: unknown[]) => {
      andCalls.push(conds);
      return { __op: 'and', conds };
    }),
  };
});

import { getUserLlmSpendSince } from '@/server/db/queries';
import { llmCalls } from '@/server/db/schema';

beforeEach(() => {
  whereCalls.length = 0;
  eqCalls.length = 0;
  gtCalls.length = 0;
  andCalls.length = 0;
  canned.rows = [];
});

describe('getUserLlmSpendSince', () => {
  it('returns the summed cost as a JS number (numeric column comes back as a string)', async () => {
    canned.rows = [{ total: '4.5000' }];
    const spent = await getUserLlmSpendSince('u1', new Date('2026-06-15T00:00:00Z'));
    expect(spent).toBe(4.5);
  });

  it('filters by userId AND ts > since (cross-tenant + window guard)', async () => {
    const since = new Date('2026-06-15T12:00:00Z');
    await getUserLlmSpendSince('u1', since);

    expect(whereCalls.length).toBe(1);
    expect(eqCalls).toContainEqual([llmCalls.userId, 'u1']);
    expect(gtCalls).toContainEqual([llmCalls.ts, since]);
    // the two predicates are combined under a single and()
    expect(andCalls.length).toBe(1);
    expect(andCalls[0]).toHaveLength(2);
  });

  it('returns 0 when there is nothing in the window', async () => {
    canned.rows = [{ total: null }];
    expect(await getUserLlmSpendSince('u1', new Date())).toBe(0);
  });
});
