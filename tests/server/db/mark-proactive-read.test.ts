import { describe, it, expect, vi, beforeEach } from 'vitest';

// markProactiveRead marks proactive messages read by EXACT id, never by a read-back
// `created_at` Date bound. The regression this guards: node-postgres truncates timestamptz
// µs→ms on read, so a `lte(created_at, upTo)` bound built from a returned row's Date would
// never match that row's stored (µs-precise) created_at — leaving the newest delivered
// message unread and re-delivered forever by the poller. Same precision hazard the workbook
// compaction CAS documents at ~queries.ts:786 (foldWorkbook / liveNoteWhere).
const { whereRef, inArrayCalls, lteCalls } = vi.hoisted(() => ({
  whereRef: { current: undefined as unknown },
  inArrayCalls: [] as Array<[unknown, unknown]>,
  lteCalls: [] as Array<[unknown, unknown]>,
}));

vi.mock('@/server/db/client', () => ({
  db: {
    update: () => ({
      set: () => ({
        where: (cond: unknown) => {
          whereRef.current = cond;
          return { returning: () => Promise.resolve([{ id: 'm1' }]) };
        },
      }),
    }),
  },
}));

// drizzle markers as plain objects so a test can read back the exact columns/values matched
// without depending on drizzle SQL-AST internals.
vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return {
    ...actual,
    and: (...conds: unknown[]) => ({ __op: 'and', conds }),
    eq: (col: unknown, val: unknown) => ({ __op: 'eq', col, val }),
    isNull: (col: unknown) => ({ __op: 'isNull', col }),
    inArray: (col: unknown, val: unknown) => {
      inArrayCalls.push([col, val]);
      return { __op: 'inArray', col, val };
    },
    lte: (col: unknown, val: unknown) => {
      lteCalls.push([col, val]);
      return { __op: 'lte', col, val };
    },
  };
});

import { markProactiveRead } from '@/server/db/queries';
import { chatMessages } from '@/server/db/schema';

function conds(): Array<Record<string, unknown>> {
  const top = whereRef.current as { conds?: unknown[] } | undefined;
  return (top?.conds ?? []) as Array<Record<string, unknown>>;
}

beforeEach(() => {
  whereRef.current = undefined;
  inArrayCalls.length = 0;
  lteCalls.length = 0;
});

describe('markProactiveRead', () => {
  it('marks EXACTLY the given ids read — by id, never by a created_at timestamp bound', async () => {
    const marked = await markProactiveRead('u1', 'goal-1', ['id-a', 'id-b']);
    expect(marked).toBe(1);

    // The delivered rows are matched by their exact ids...
    expect(inArrayCalls).toEqual([[chatMessages.id, ['id-a', 'id-b']]]);
    // ...and NEVER by a `lte(created_at, <Date>)` bound. A read-back Date is ms-truncated
    // while the stored created_at keeps µs, so a timestamp bound would silently drop the
    // newest delivered row (re-delivery bug). This assertion is the regression guard.
    expect(lteCalls).toEqual([]);

    // Defense-in-depth: user / source / unread / goal conditions ride alongside the id match.
    expect(conds()).toContainEqual({ __op: 'eq', col: chatMessages.userId, val: 'u1' });
    expect(conds()).toContainEqual({ __op: 'eq', col: chatMessages.source, val: 'proactive' });
    expect(conds()).toContainEqual({ __op: 'isNull', col: chatMessages.readAt });
    expect(conds()).toContainEqual({ __op: 'eq', col: chatMessages.goalId, val: 'goal-1' });
    expect(conds()).toContainEqual({ __op: 'inArray', col: chatMessages.id, val: ['id-a', 'id-b'] });
  });

  it('scopes to a null goal (pre-goal thread) when goalId is null', async () => {
    await markProactiveRead('u1', null, ['id-a']);
    expect(conds()).toContainEqual({ __op: 'isNull', col: chatMessages.goalId });
    expect(conds()).toContainEqual({ __op: 'inArray', col: chatMessages.id, val: ['id-a'] });
  });

  it('marks ALL unread proactive when ids is omitted (chat page-load caller) — no id/timestamp bound', async () => {
    await markProactiveRead('u1', 'goal-1');
    // No id restriction and no timestamp bound: the whole unread proactive thread clears.
    expect(inArrayCalls).toEqual([]);
    expect(lteCalls).toEqual([]);
    expect(conds()).toContainEqual({ __op: 'eq', col: chatMessages.userId, val: 'u1' });
    expect(conds()).toContainEqual({ __op: 'eq', col: chatMessages.goalId, val: 'goal-1' });
  });
});
