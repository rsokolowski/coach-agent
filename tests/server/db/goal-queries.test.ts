// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Call-ordered result queue. getSelectedGoal composes readUserState + getGoalById +
// getActiveGoal, and each of those resolves its query at `.limit()`. We can't intercept
// the sibling calls with vi.spyOn (ESM local bindings), so we drive real branch behavior
// by queueing the rows each successive `.limit()` chain returns, in call order. The test
// then asserts WHICH branch ran (pointer→owned, pointer→dangling→active, no pointer→active),
// not SQL identity.
const limitResults = vi.hoisted(() => ({ queue: [] as unknown[][] }));

vi.mock('@/server/db/client', () => {
  const next = () => Promise.resolve(limitResults.queue.shift() ?? []);
  const limit = vi.fn(next);
  // `where` is both chainable (.limit()/.orderBy()) AND awaitable — getGoalsByName
  // awaits the .where() result directly (no .limit()), consuming one queued row-set.
  const where = vi.fn(() => ({
    limit,
    orderBy: vi.fn(next),
    then: (...a: Parameters<Promise<unknown[]>['then']>) => next().then(...a),
  }));
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));
  return { db: { select } };
});

import * as q from '@/server/db/queries';

beforeEach(() => {
  limitResults.queue.length = 0;
});

describe('getSelectedGoal', () => {
  it('falls back to the active goal when no pointer is set', async () => {
    // (a) user_state empty → readUserState returns null → skip getGoalById → getActiveGoal.
    limitResults.queue.push(
      [], // readUserState → no row
      [{ id: 'g-active', status: 'active' }], // getActiveGoal
    );
    const sel = await q.getSelectedGoal('u1');
    expect(sel).toMatchObject({ id: 'g-active', status: 'active' });
    // Only two chains consumed: user_state + active. getGoalById was never reached.
    expect(limitResults.queue).toHaveLength(0);
  });

  it('returns the pointed goal (incl. a draft) when the pointer is set and owned', async () => {
    // (b) pointer set + owned → getGoalById returns the draft → active goal NEVER queried.
    limitResults.queue.push(
      [{ selectedGoalId: 'g-draft' }], // readUserState
      [{ id: 'g-draft', status: 'draft' }], // getGoalById
      [{ id: 'g-active', status: 'active' }], // getActiveGoal — must NOT be consumed
    );
    const sel = await q.getSelectedGoal('u1');
    expect(sel).toMatchObject({ id: 'g-draft', status: 'draft' });
    // The active-goal chain is left untouched: proof the early return fired.
    expect(limitResults.queue).toEqual([[{ id: 'g-active', status: 'active' }]]);
  });

  it('falls back to active when the pointer dangles (goal deleted)', async () => {
    // (c) pointer set but goal gone → getGoalById returns [] → fall through to getActiveGoal.
    limitResults.queue.push(
      [{ selectedGoalId: 'gone' }], // readUserState
      [], // getGoalById → not found / not owned
      [{ id: 'g-active', status: 'active' }], // getActiveGoal
    );
    const sel = await q.getSelectedGoal('u1');
    expect(sel).toMatchObject({ id: 'g-active', status: 'active' });
    expect(limitResults.queue).toHaveLength(0);
  });
});

describe('readUserState', () => {
  it('returns the row when present, null otherwise', async () => {
    limitResults.queue.push([{ selectedGoalId: 'g1' }]);
    expect(await q.readUserState('u1')).toEqual({ selectedGoalId: 'g1' });

    limitResults.queue.push([]);
    expect(await q.readUserState('u1')).toBeNull();
  });
});

describe('getGoalById', () => {
  it('returns the matching owned goal, or null when absent', async () => {
    limitResults.queue.push([{ id: 'g1', userId: 'u1' }]);
    expect(await q.getGoalById('u1', 'g1')).toMatchObject({ id: 'g1' });

    limitResults.queue.push([]);
    expect(await q.getGoalById('u1', 'nope')).toBeNull();
  });
});

const UUID = '11111111-1111-4111-8111-111111111111';

describe('getGoalByIdOrName', () => {
  it('UUID input → looks up by id (consumes a .limit() chain), ok when owned', async () => {
    limitResults.queue.push([{ id: UUID, userId: 'u1', name: 'Cel' }]);
    const r = await q.getGoalByIdOrName('u1', UUID);
    expect(r).toEqual({ kind: 'ok', goal: { id: UUID, userId: 'u1', name: 'Cel' } });
  });

  it('UUID input that is not owned → not_found', async () => {
    limitResults.queue.push([]); // getGoalById → none
    expect(await q.getGoalByIdOrName('u1', UUID)).toEqual({ kind: 'not_found' });
  });

  // C2: [OTHER_GOALS] renders the id WITH brackets (`- [<uuid>] <name> …`); the model
  // sometimes passes it back unchanged. A bracketed uuid must strip to the uuid and resolve
  // by id (consuming the .limit() chain), not fall through to a doomed name lookup.
  it('bracketed UUID `[<uuid>]` strips the brackets and resolves by id', async () => {
    limitResults.queue.push([{ id: UUID, userId: 'u1', name: 'Cel' }]);
    const r = await q.getGoalByIdOrName('u1', `[${UUID}]`);
    expect(r).toEqual({ kind: 'ok', goal: { id: UUID, userId: 'u1', name: 'Cel' } });
  });

  it('bracketed UUID with surrounding whitespace also resolves by id', async () => {
    limitResults.queue.push([{ id: UUID, userId: 'u1', name: 'Cel' }]);
    const r = await q.getGoalByIdOrName('u1', `  [${UUID}]  `);
    expect(r).toEqual({ kind: 'ok', goal: { id: UUID, userId: 'u1', name: 'Cel' } });
  });

  it('non-UUID input → resolves by name (consumes a .where() chain), single match → ok', async () => {
    limitResults.queue.push([{ id: 'g-name', userId: 'u1', name: 'Szpagat poprzeczny' }]);
    const r = await q.getGoalByIdOrName('u1', 'Szpagat poprzeczny');
    expect(r).toEqual({ kind: 'ok', goal: { id: 'g-name', userId: 'u1', name: 'Szpagat poprzeczny' } });
  });

  it('name with no match → not_found', async () => {
    limitResults.queue.push([]); // getGoalsByName → none
    expect(await q.getGoalByIdOrName('u1', 'Nie ma takiego')).toEqual({ kind: 'not_found' });
  });

  it('name matching >1 goal → ambiguous with candidate ids', async () => {
    limitResults.queue.push([
      { id: 'g-1', userId: 'u1', name: 'Bieganie' },
      { id: 'g-2', userId: 'u1', name: 'bieganie' },
    ]);
    expect(await q.getGoalByIdOrName('u1', 'Bieganie')).toEqual({
      kind: 'ambiguous',
      ids: ['g-1', 'g-2'],
    });
  });
});
