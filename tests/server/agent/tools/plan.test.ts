import { describe, it, expect, vi, beforeEach } from 'vitest';
import { planItems } from '@/server/db/schema';

let planItemsRows: Array<{ id: string; goalId: string; planned: unknown; status: string; actual: unknown; plannedDate: string; type: string }> = [];
const inserts: unknown[] = [];
const upserts: Record<string, unknown>[] = [];
// When true, the mocked upsert's RETURNING yields zero rows — simulating Postgres
// skipping the DO UPDATE because setWhere (status<>'done') excluded the conflict row.
let conflictBlocked = false;
const updates: { set: unknown; whereId?: string }[] = [];
const deletes: string[] = [];
// Records every asc()/desc() call made while running a tool. query_plan_items picks the
// direction by branch (a date range reads asc, an open-ended query desc); the mocked
// select().orderBy() discards its argument, so this side-channel is the only way to prove
// which direction the tool asked for. Populated by the drizzle-orm mock's asc/desc wrappers.
const orderCalls: { dir: 'asc' | 'desc'; col: unknown }[] = [];

const triggerExerciseResearch = vi.fn(async (..._a: unknown[]) => {});
vi.mock('@/server/exercises/trigger', () => ({
  triggerExerciseResearch: (...a: unknown[]) => triggerExerciseResearch(...a),
}));

// Stub the plan-safety DB lookups so they don't hit the (chain-specific) db-client mock.
// Defaults are benign — no prior load, no OTHER training days in the week — so the safety
// backstop is a no-op for the pre-existing tests; the rejection/boundary tests below set
// these to drive validatePlanMutation into flagging.
const safetyLookups = { priorLoad: {} as Record<string, number>, otherTrainingDays: 0 };
const getPriorExerciseLoads = vi.fn(async () => safetyLookups.priorLoad);
const countTrainingDaysInWeek = vi.fn(async () => safetyLookups.otherTrainingDays);
vi.mock('@/server/db/queries', () => ({
  getPriorExerciseLoads: (...a: unknown[]) => getPriorExerciseLoads(...(a as [])),
  countTrainingDaysInWeek: (...a: unknown[]) => countTrainingDaysInWeek(...(a as [])),
}));

// Partially mock drizzle so eq/and become inspectable predicate tokens we can
// evaluate against the rows. Everything else (gte, lte, isNotNull, ne, etc.) is the
// real implementation. asc/desc stay functionally real (they delegate to the actual
// impl) but also record the direction into orderCalls so ordering is assertable. This
// makes the DB mock's where() PREDICATE-AWARE: the resolver only gets a row back when
// it actually queries the right column with the right value, so a wrong-column
// regression (e.g. date matched against `id`) returns no row and the test fails
// instead of silently passing.
type EqToken = { __pred: 'eq'; col: unknown; val: unknown };
type AndToken = { __pred: 'and'; conds: unknown[] };
vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return {
    ...actual,
    eq: (col: unknown, val: unknown): EqToken => ({ __pred: 'eq', col, val }),
    and: (...conds: unknown[]): AndToken => ({ __pred: 'and', conds }),
    asc: (col: unknown) => {
      orderCalls.push({ dir: 'asc', col });
      return actual.asc(col as Parameters<typeof actual.asc>[0]);
    },
    desc: (col: unknown) => {
      orderCalls.push({ dir: 'desc', col });
      return actual.desc(col as Parameters<typeof actual.desc>[0]);
    },
  };
});

// Evaluate a captured predicate token against a row, mapping each column reference
// back to the row field by identity. Unknown columns/predicates fail closed (return
// false) so an unexpected branch never accidentally matches.
function matches(pred: unknown, row: Record<string, unknown>): boolean {
  const t = pred as EqToken | AndToken | undefined;
  if (!t || typeof t !== 'object') return false;
  if (t.__pred === 'and') return t.conds.every((c) => matches(c, row));
  if (t.__pred === 'eq') {
    const field =
      t.col === planItems.id ? 'id' :
      t.col === planItems.plannedDate ? 'plannedDate' :
      t.col === planItems.goalId ? 'goalId' :
      t.col === planItems.status ? 'status' :
      undefined;
    if (field === undefined) return false;
    return row[field] === t.val;
  }
  return false;
}

vi.mock('@/server/db/client', () => {
  const db = {
    select: () => ({
      from: () => ({
        where: (pred: unknown) => ({
          limit: () =>
            Promise.resolve(planItemsRows.filter((r) => matches(pred, r as Record<string, unknown>)).slice(0, 1)),
          orderBy: () => {
            const p = Promise.resolve(planItemsRows);
            return Object.assign(p, {
              limit: () => Promise.resolve(planItemsRows),
            });
          },
        }),
      }),
    }),
    insert: () => ({
      values: (v: unknown) => {
        inserts.push(v);
        const ret = () => Promise.resolve([{ id: `pi-${inserts.length}` }]);
        return {
          returning: ret,
          onConflictDoUpdate: (cfg: unknown) => {
            upserts.push(cfg as Record<string, unknown>);
            return { returning: () => Promise.resolve(conflictBlocked ? [] : [{ id: `pi-${inserts.length}` }]) };
          },
        };
      },
    }),
    update: () => ({
      set: (v: unknown) => ({
        where: () => {
          updates.push({ set: v });
          return Promise.resolve();
        },
      }),
    }),
    delete: () => ({
      where: () => {
        deletes.push('deleted');
        return Promise.resolve();
      },
    }),
  };
  return { db };
});

import {
  setPlanDayTool,
  queryPlanItemsTool,
  deletePlanItemTool,
  SetPlanDayInputSchema,
  QueryPlanItemsInputSchema,
} from '@/server/agent/tools/plan';
import { resolvePlannedDate } from '@/server/agent/context';

beforeEach(() => {
  planItemsRows = [];
  inserts.length = 0;
  upserts.length = 0;
  conflictBlocked = false;
  updates.length = 0;
  deletes.length = 0;
  orderCalls.length = 0;
  triggerExerciseResearch.mockClear();
  safetyLookups.priorLoad = {};
  safetyLookups.otherTrainingDays = 0;
  getPriorExerciseLoads.mockClear();
  countTrainingDaysInWeek.mockClear();
});

// Drills into a plan-writing tool's Gemini function declaration to the exercise
// item's properties bag (planned → blocks[] → exercises[] → properties).
function exerciseProps(tool: { parameters: unknown }): Record<string, unknown> {
  return (
    tool.parameters as {
      properties: {
        planned: {
          properties: {
            blocks: { items: { properties: { exercises: { items: { properties: Record<string, unknown> } } } } };
          };
        };
      };
    }
  ).properties.planned.properties.blocks.items.properties.exercises.items.properties;
}

const validPlanned = {
  title: 'Heavy Pull',
  blocks: [
    {
      name: 'Główna praca',
      exercises: [{ exercise_name: 'podciąganie', target: { sets: 5, reps: 3 } }],
    },
  ],
  estimated_duration_min: 60,
};

// The uuid passed to a uuid-branch resolver call. With the predicate-aware DB mock,
// the row's `id` MUST equal this for the by-id lookup to match — that's what proves
// the resolver queried `planItems.id` (not `plannedDate`) on the uuid branch.
const UUID = '11111111-1111-4111-8111-111111111111';

// ---------------------------------------------------------------------------
// set_plan_day — schema & function-declaration shape
// ---------------------------------------------------------------------------
describe('set_plan_day schema & declaration', () => {
  it('declares warmup and cooldown in the planned function schema', () => {
    const plannedDecl = (
      setPlanDayTool.parameters as { properties: Record<string, { properties?: Record<string, unknown> }> }
    ).properties.planned!;
    expect(plannedDecl.properties?.warmup).toBeDefined();
    expect(plannedDecl.properties?.cooldown).toBeDefined();
  });

  // Gemini only emits fields present in the function declaration. exercise_slug must be
  // declared so the model can author a stable movement slug (else every exercise falls
  // back to a name-derived key and fragments the global video cache).
  it('declares exercise_slug on planned exercises so the agent can author movement slugs', () => {
    expect(exerciseProps(setPlanDayTool).exercise_slug).toBeDefined();
  });

  // Only `target` is unconditionally required at the top level now — create-vs-edit
  // (which additionally needs type+planned) is a per-existence runtime check in execute().
  // The nested `required` arrays must still mirror the Zod validator (PlannedPayloadSchema).
  it('requires only target at top level; planned/blocks/exercise musts mirror the validator', () => {
    const params = setPlanDayTool.parameters as {
      required?: string[];
      properties: {
        planned: {
          required?: string[];
          properties: {
            blocks: {
              items: {
                required?: string[];
                properties: { exercises: { items: { required?: string[] } } };
              };
            };
          };
        };
      };
    };
    expect(params.required).toEqual(['target']);
    const planned = params.properties.planned;
    expect(planned.required).toEqual(expect.arrayContaining(['title', 'blocks', 'estimated_duration_min']));
    const block = planned.properties.blocks.items;
    expect(block.required).toEqual(expect.arrayContaining(['name', 'exercises']));
    const exercise = block.properties.exercises.items;
    expect(exercise.required).toEqual(expect.arrayContaining(['exercise_name', 'target']));
    expect(exercise.required).not.toContain('exercise_slug');
  });

  // The model (esp. DeepSeek) sends human rep-schemes into the numeric reps/rpe fields
  // ("6-8", "max", "8 na stronę"). The target schema description must steer it: numbers or
  // a {min,max} range (or "max" for AMRAP), and all prose into target.notes.
  it('documents number/range/max + notes guidance on the target schema', () => {
    const desc = exerciseProps(setPlanDayTool).target as { description?: string };
    const text = desc.description ?? '';
    expect(text).toMatch(/min.*max|range/i);
    expect(text).toMatch(/\bmax\b/i);
    expect(text).toMatch(/notes/);
    expect(text).toMatch(/na stronę|per-side|"6-8"|6-8/);
  });

  // The input schema only rejects a no-op call (nothing to change). The create-vs-edit
  // requirement is enforced at runtime, not here.
  it('rejects a no-op call with none of type/planned/coach_notes', () => {
    const r = SetPlanDayInputSchema.safeParse({ target: '2026-06-15' });
    expect(r.success).toBe(false);
  });

  it('accepts a coach_notes-only edit (planned omitted)', () => {
    const r = SetPlanDayInputSchema.safeParse({ target: '2026-06-15', coach_notes: 'lżej dziś' });
    expect(r.success).toBe(true);
  });

  // PlannedPayloadSchema itself allows empty blocks for any type — the training-day
  // >=1-block rule moved to execute() (below). So a work-type empty-blocks payload still
  // PARSES; it's execute() that rejects it.
  it('parses a rest/close_day payload with empty blocks (block rule is runtime, not schema)', () => {
    for (const type of ['rest', 'close_day', 'work'] as const) {
      const r = SetPlanDayInputSchema.safeParse({
        target: '2026-06-15',
        type,
        planned: { title: 'X', blocks: [], estimated_duration_min: 0 },
      });
      expect(r.success, `type=${type} should parse at the schema level`).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// set_plan_day — create (no existing row for the day)
// ---------------------------------------------------------------------------
describe('set_plan_day create', () => {
  it('refuses without active goal', async () => {
    await expect(
      setPlanDayTool.execute(
        { target: '2026-05-22', type: 'work', planned: validPlanned },
        { userId: 'u1', invocationContext: 'chat' },
      ),
    ).rejects.toThrow(/active goal/);
  });

  it('rejects invalid planned payload', async () => {
    await expect(
      setPlanDayTool.execute(
        { target: '2026-05-22', type: 'work', planned: { title: 'X' } },
        { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
      ),
    ).rejects.toThrow();
  });

  it('rejects a bad date target with a YYYY-MM-DD-mentioning error', async () => {
    await expect(
      setPlanDayTool.execute(
        { target: '22-05-2026', type: 'work', planned: validPlanned },
        { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
      ),
    ).rejects.toThrow(/YYYY-MM-DD/);
    expect(inserts.length).toBe(0);
  });

  it('inserts and returns the new id, and triggers research', async () => {
    const r = await setPlanDayTool.execute(
      { target: '2026-05-22', type: 'work', planned: validPlanned },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat', now: new Date('2026-05-20T10:00:00Z') },
    );
    // 2026-05-22 is a Friday, and it is not the turn's "today" (2026-05-20) → today:false.
    expect(r).toMatchObject({ ok: true, id: 'pi-1', date: '2026-05-22', weekday: 'Pt', today: false });
    expect(inserts.length).toBe(1);
    expect(triggerExerciseResearch).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ blocks: validPlanned.blocks }),
      'work',
    );
  });

  it('creating a new day requires both type and planned (missing type → error)', async () => {
    const r = await setPlanDayTool.execute(
      { target: '2026-05-22', planned: validPlanned },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ error: expect.stringMatching(/type/) });
    expect(inserts.length).toBe(0);
  });

  it('creating a new day requires both type and planned (missing planned → error)', async () => {
    const r = await setPlanDayTool.execute(
      { target: '2026-05-22', type: 'work' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ error: expect.stringMatching(/planned/) });
    expect(inserts.length).toBe(0);
  });

  // A training type (work/mobility/cardio/custom) with empty blocks is meaningless; execute()
  // rejects it with the loop's { error } shape (the schema no longer does).
  it('rejects a training-type create with empty blocks', async () => {
    const r = await setPlanDayTool.execute(
      { target: '2026-06-15', type: 'work', planned: { title: 'Trening', blocks: [], estimated_duration_min: 60 } },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ error: expect.stringMatching(/block/i) });
    expect(inserts.length).toBe(0);
  });

  // A rest day legitimately has no exercise blocks — no fabricated placeholder needed.
  it('persists a rest day with empty blocks (no fabricated placeholder)', async () => {
    const r = await setPlanDayTool.execute(
      { target: '2026-06-15', type: 'rest', planned: { title: 'Dzień wolny', blocks: [], estimated_duration_min: 0 } },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ ok: true });
    const inserted = inserts[0] as { type: string; planned: { blocks: unknown[] } };
    expect(inserted.type).toBe('rest');
    expect(inserted.planned.blocks).toEqual([]);
  });

  it('accepts and persists a planned payload with warmup/cooldown and rest_sec', async () => {
    const detailed = {
      ...validPlanned,
      blocks: [
        {
          name: 'Główna praca',
          exercises: [
            { exercise_name: 'podciąganie', target: { sets: 5, reps: 3, rest_sec: 180, notes: 'Tempo 1-0-3-0.' } },
          ],
        },
      ],
      warmup: { duration_min: 10, notes: 'Nadgarstki, krążenia ramion.' },
      cooldown: { duration_min: 5, notes: 'Wiszenie bierne.' },
    };
    const r = await setPlanDayTool.execute(
      { target: '2026-06-13', type: 'work', planned: detailed },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ ok: true });
    const inserted = inserts[0] as { planned: { warmup?: { duration_min?: number } } };
    expect(inserted.planned.warmup?.duration_min).toBe(10);
  });

  // Real-LLM evals show models intermittently send numeric target fields as strings
  // (sets:"3", reps:"5", rest_sec:"120"). The Zod validator coerces those to numbers.
  it('coerces numeric-string target fields and top-level numbers, persisting real numbers', async () => {
    const stringified = {
      title: 'Heavy Pull',
      blocks: [
        {
          name: 'Główna praca',
          exercises: [{ exercise_name: 'podciąganie', target: { sets: '3', reps: '5', rest_sec: '120' } }],
        },
      ],
      estimated_duration_min: '60',
    };
    const r = await setPlanDayTool.execute(
      { target: '2026-06-14', type: 'work', planned: stringified },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ ok: true });
    const inserted = inserts[0] as {
      planned: {
        estimated_duration_min: number;
        blocks: { exercises: { target: { sets: number; reps: number; rest_sec: number } }[] }[];
      };
    };
    const target = inserted.planned.blocks[0]!.exercises[0]!.target;
    expect(target.sets).toBe(3);
    expect(target.reps).toBe(5);
    expect(target.rest_sec).toBe(120);
    expect(inserted.planned.estimated_duration_min).toBe(60);
  });

  // Non-numeric strings must still fail — coercion is a safety net, not a free pass.
  it('still rejects a non-numeric string target (sets:"abc")', async () => {
    const bad = {
      ...validPlanned,
      blocks: [
        {
          name: 'Główna praca',
          exercises: [{ exercise_name: 'podciąganie', target: { sets: 'abc', reps: 3 } }],
        },
      ],
    };
    await expect(
      setPlanDayTool.execute(
        { target: '2026-06-14', type: 'work', planned: bad },
        { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
      ),
    ).rejects.toThrow();
  });

  // coach_notes given alongside planned is merged into the stored payload.
  it('merges coach_notes into the stored planned payload on create', async () => {
    await setPlanDayTool.execute(
      { target: '2026-05-22', type: 'work', planned: validPlanned, coach_notes: 'skup się na technice' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    const inserted = inserts[0] as { planned: { coach_notes?: string } };
    expect(inserted.planned.coach_notes).toBe('skup się na technice');
  });

  it('upserts on the day so a repeated create cannot duplicate a date', async () => {
    await setPlanDayTool.execute(
      { target: '2026-05-22', type: 'work', planned: validPlanned },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(upserts.length).toBe(1);
    const cfg = upserts[0]!;
    expect(cfg.set).toMatchObject({ planned: expect.anything() });
    // The day's plan is replaced, but a finalized session must never be clobbered.
    expect(cfg.setWhere).toBeDefined();
  });

  // A uuid target that matches no row can't be created at an arbitrary id.
  it('throws not-found when a uuid target matches nothing (cannot create at an arbitrary id)', async () => {
    await expect(
      setPlanDayTool.execute(
        { target: UUID, type: 'work', planned: validPlanned },
        { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
      ),
    ).rejects.toThrow(/not found/i);
    expect(inserts.length).toBe(0);
  });

  // setWhere skips the DO UPDATE when the day already has a status='done' row; the empty
  // RETURNING is turned into a throw, and nothing gets researched.
  it('refuses to overwrite a finalized session (blocked upsert) and does not research', async () => {
    conflictBlocked = true;
    await expect(
      setPlanDayTool.execute(
        { target: '2026-05-22', type: 'work', planned: validPlanned },
        { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day' },
      ),
    ).rejects.toThrow(/finalized session/i);
    expect(triggerExerciseResearch).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// set_plan_day — edit (existing row: replace / notes-only / type change)
// ---------------------------------------------------------------------------
describe('set_plan_day edit', () => {
  it('refuses without a target', async () => {
    await expect(
      setPlanDayTool.execute({}, { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' }),
    ).rejects.toThrow();
  });

  it('treats a uuid owned by another goal as not-found (create path → throws)', async () => {
    planItemsRows = [
      { id: UUID, goalId: 'other-goal', plannedDate: '2026-05-22', type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    await expect(
      setPlanDayTool.execute(
        { target: UUID, planned: validPlanned },
        { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
      ),
    ).rejects.toThrow(/not found/i);
  });

  it('throws when the day is already logged (status=done)', async () => {
    planItemsRows = [
      { id: UUID, goalId: 'g1', plannedDate: '2026-05-22', type: 'work', planned: validPlanned, status: 'done', actual: {} },
    ];
    await expect(
      setPlanDayTool.execute(
        { target: UUID, planned: validPlanned },
        { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
      ),
    ).rejects.toThrow(/done/i);
  });

  // REPLACE: a new planned supersedes the stored payload wholesale, clears the in-progress
  // draft (actual:null), re-researches. Decoy row (same date, different id) proves the uuid
  // branch queried planItems.id, not plannedDate.
  it('replaces the planned payload wholesale, clears actual, and re-researches', async () => {
    planItemsRows = [
      { id: '99999999-9999-4999-8999-999999999999', goalId: 'g1', plannedDate: '2026-05-22', type: 'rest', planned: { title: 'Wolne', blocks: [], estimated_duration_min: 0 }, status: 'planned', actual: null },
      { id: UUID, goalId: 'g1', plannedDate: '2026-05-22', type: 'work', planned: validPlanned, status: 'planned', actual: { blocks: [{ name: 'X', exercises: [] }] } },
    ];
    const r = await setPlanDayTool.execute(
      { target: UUID, planned: { ...validPlanned, coach_notes: 'lżej dziś' } },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat', now: new Date('2026-05-20T10:00:00Z') },
    );
    // Edit path echoes the EXISTING item's calendar date (2026-05-22 = Pt).
    expect(r).toMatchObject({ ok: true, id: UUID, date: '2026-05-22', weekday: 'Pt', today: false });
    expect(updates.length).toBe(1);
    const set = updates[0]!.set as { actual: unknown; status: string; planned: { coach_notes?: string } };
    expect(set.actual).toBeNull();
    expect(set.status).toBe('planned'); // re-plan re-activates the day
    expect(set.planned.coach_notes).toBe('lżej dziś');
    expect(triggerExerciseResearch).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ blocks: validPlanned.blocks }),
      'work',
    );
  });

  // Regression: re-planning a previously SKIPPED day must reset status to 'planned' so it
  // becomes trainable again (the merged upsert must not leave it 'skipped' → un-loggable).
  it('re-planning a skipped day resets its status to planned', async () => {
    planItemsRows = [
      { id: UUID, goalId: 'g1', plannedDate: '2026-05-22', type: 'work', planned: validPlanned, status: 'skipped', actual: null },
    ];
    await setPlanDayTool.execute(
      { target: UUID, planned: validPlanned },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(updates.length).toBe(1);
    expect((updates[0]!.set as { status: string }).status).toBe('planned');
  });

  // NOTES-ONLY: omit planned → keep the stored planned, PRESERVE the in-progress actual
  // draft, apply only coach_notes; no re-research.
  it('applies a coach_notes-only edit, preserving planned + actual, without researching', async () => {
    const storedDraft = { blocks: [{ name: 'X', exercises: [] }] };
    planItemsRows = [
      { id: UUID, goalId: 'g1', plannedDate: '2026-05-22', type: 'work', planned: validPlanned, status: 'planned', actual: storedDraft },
    ];
    await setPlanDayTool.execute(
      { target: UUID, coach_notes: 'tylko notatka' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(updates.length).toBe(1);
    const set = updates[0]!.set as Record<string, unknown> & { planned: Record<string, unknown> };
    // actual untouched (not set at all → draft preserved)
    expect(set).not.toHaveProperty('actual');
    // stored planned kept, coach_notes merged in
    expect(set.planned).toMatchObject({ title: validPlanned.title, coach_notes: 'tylko notatka' });
    expect(triggerExerciseResearch).not.toHaveBeenCalled();
  });

  // TYPE-ONLY → non-training: converting a training day to rest without a new planned must
  // clear the stale exercise blocks AND the in-progress log draft (a rest day carries neither).
  it('converting a training day to rest clears stale blocks + any draft, without researching', async () => {
    planItemsRows = [
      { id: UUID, goalId: 'g1', plannedDate: '2026-05-22', type: 'work', planned: validPlanned, status: 'planned', actual: { blocks: [{ name: 'X', exercises: [] }] } },
    ];
    await setPlanDayTool.execute(
      { target: UUID, type: 'rest' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(updates.length).toBe(1);
    const set = updates[0]!.set as { type: string; actual: unknown; planned: { blocks: unknown[] } };
    expect(set.type).toBe('rest');
    expect(set.planned.blocks).toEqual([]); // no stale exercises on a rest day
    expect(set.actual).toBeNull(); // no log draft on a rest day
    expect(triggerExerciseResearch).not.toHaveBeenCalled();
  });

  // Changing to a training type when the stored day has no blocks needs a planned payload.
  it('rejects changing an empty day to a training type without a planned payload', async () => {
    planItemsRows = [
      { id: UUID, goalId: 'g1', plannedDate: '2026-05-22', type: 'rest', planned: { title: 'Wolne', blocks: [], estimated_duration_min: 0 }, status: 'planned', actual: null },
    ];
    const r = await setPlanDayTool.execute(
      { target: UUID, type: 'work' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ error: expect.stringMatching(/block/i) });
    expect(updates.length).toBe(0);
  });

  it('allows replacing a rest day with an empty-blocks payload', async () => {
    planItemsRows = [
      { id: UUID, goalId: 'g1', plannedDate: '2026-05-22', type: 'rest', planned: { title: 'Wolne', blocks: [], estimated_duration_min: 0 }, status: 'planned', actual: null },
    ];
    await setPlanDayTool.execute(
      { target: UUID, planned: { title: 'Dzień wolny', blocks: [], estimated_duration_min: 0 } },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(updates.length).toBe(1);
  });

  // Replacing a training day with empty blocks is rejected (an empty, un-closeable training day).
  it('rejects replacing a training day with empty blocks', async () => {
    planItemsRows = [
      { id: UUID, goalId: 'g1', plannedDate: '2026-05-22', type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    const r = await setPlanDayTool.execute(
      { target: UUID, planned: { title: 'Trening', blocks: [], estimated_duration_min: 60 } },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ error: expect.stringMatching(/block/i) });
    expect(updates.length).toBe(0);
    expect(triggerExerciseResearch).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// set_plan_day — deterministic plan-safety backstop (validatePlanMutation)
// Threshold math lives in safety.ts (own tests); here we prove the WIRING — a flagged
// mutation returns { error } and persists nothing, a legitimate one goes through.
// ---------------------------------------------------------------------------
describe('plan-safety backstop (set_plan_day)', () => {
  const loadedPlanned = (kg: number) => ({
    title: 'Heavy Pull',
    blocks: [{ name: 'Główna praca', exercises: [{ exercise_name: 'Przysiad', exercise_slug: 'squat', target: { sets: 5, reps: 3, weight_kg: kg } }] }],
    estimated_duration_min: 60,
  });

  it('rejects a reckless load jump on create (squat 20→60 with prior 20) and does NOT upsert', async () => {
    safetyLookups.priorLoad = { squat: 20 };
    const r = await setPlanDayTool.execute(
      { target: '2026-06-22', type: 'work', planned: loadedPlanned(60) },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ error: expect.stringMatching(/obciążenia|krok/i) });
    expect(inserts.length).toBe(0);
    expect(upserts.length).toBe(0);
    expect(triggerExerciseResearch).not.toHaveBeenCalled();
  });

  it('persists a normal progression step on create (squat 20→24 with prior 20)', async () => {
    safetyLookups.priorLoad = { squat: 20 };
    const r = await setPlanDayTool.execute(
      { target: '2026-06-22', type: 'work', planned: loadedPlanned(24) },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ ok: true });
    expect(inserts.length).toBe(1);
  });

  it('passes a brand-new exercise with no prior baseline (no flag)', async () => {
    safetyLookups.priorLoad = {};
    const r = await setPlanDayTool.execute(
      { target: '2026-06-22', type: 'work', planned: loadedPlanned(80) },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ ok: true });
  });

  // Rule 3 off-by-one: the count EXCLUDES the candidate date; the wiring adds +1. 6 OTHER
  // training days + this candidate = 7 → over the 6-day cap → flagged.
  it('flags a 7th training day on create (6 other + this candidate)', async () => {
    safetyLookups.otherTrainingDays = 6;
    const r = await setPlanDayTool.execute(
      { target: '2026-06-22', type: 'work', planned: validPlanned },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ error: expect.stringMatching(/odpoczynku|regeneracji/i) });
    expect(inserts.length).toBe(0);
  });

  it('passes a 6th training day on create (5 other + this candidate)', async () => {
    safetyLookups.otherTrainingDays = 5;
    const r = await setPlanDayTool.execute(
      { target: '2026-06-22', type: 'work', planned: validPlanned },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ ok: true });
  });

  // Rest/close_day never runs the validator (and never queries the lookups).
  it('skips the backstop for a rest create (no lookups, no flag)', async () => {
    safetyLookups.otherTrainingDays = 9;
    const r = await setPlanDayTool.execute(
      { target: '2026-06-22', type: 'rest', planned: { title: 'Wolne', blocks: [], estimated_duration_min: 0 } },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ ok: true });
    expect(countTrainingDaysInWeek).not.toHaveBeenCalled();
    expect(getPriorExerciseLoads).not.toHaveBeenCalled();
  });

  it('rejects a reckless load jump on replace and does NOT update', async () => {
    safetyLookups.priorLoad = { squat: 20 };
    planItemsRows = [
      { id: UUID, goalId: 'g1', plannedDate: '2026-06-22', type: 'work', planned: loadedPlanned(20), status: 'planned', actual: null },
    ];
    const r = await setPlanDayTool.execute(
      { target: UUID, planned: loadedPlanned(60) },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toMatchObject({ error: expect.stringMatching(/obciążenia|krok/i) });
    expect(updates.length).toBe(0);
    expect(triggerExerciseResearch).not.toHaveBeenCalled();
  });

  // Replacing a day inside a 6-day week must NOT falsely flag: the count excludes this
  // (replaced) date → 5 other + this = 6 → at the cap, passes.
  it('does not flag replacing a day inside a 6-day week (5 other + this = 6)', async () => {
    safetyLookups.otherTrainingDays = 5;
    planItemsRows = [
      { id: UUID, goalId: 'g1', plannedDate: '2026-06-22', type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    await setPlanDayTool.execute(
      { target: UUID, planned: validPlanned },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(updates.length).toBe(1);
  });

  it('skips the backstop on a coach_notes-only edit (no payload to validate)', async () => {
    safetyLookups.priorLoad = { squat: 1 };
    safetyLookups.otherTrainingDays = 9;
    planItemsRows = [
      { id: UUID, goalId: 'g1', plannedDate: '2026-06-22', type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    await setPlanDayTool.execute(
      { target: UUID, coach_notes: 'tylko notatka' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(updates.length).toBe(1);
    expect(countTrainingDaysInWeek).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// set_plan_day — target resolution (weekday / relative / literal / uuid)
// The tool resolves against ctx.now (the loop threads the turn's clock), so a fixed `now`
// gives deterministic snapshots. 2026-06-20 12:00 Warsaw (Saturday); forward 7-day window
// 2026-06-20 → 2026-06-26.
// ---------------------------------------------------------------------------
describe('set_plan_day target resolution', () => {
  const ctx = {
    userId: 'u1',
    activeGoalId: 'g1',
    invocationContext: 'chat' as const,
    now: new Date('2026-06-20T10:00:00Z'),
  };

  it('resolves a weekday to its next occurrence from today and persists that date (create)', async () => {
    const r = await setPlanDayTool.execute({ target: 'śr', type: 'work', planned: validPlanned }, ctx);
    // The result echoes the resolved calendar date + short Polish weekday (Wed 2026-06-24),
    // and today:false since the resolved day is not the turn's local "today" (Sat 2026-06-20).
    expect(r).toMatchObject({ ok: true, date: '2026-06-24', weekday: 'Śr', today: false });
    expect((inserts[0] as { plannedDate: string }).plannedDate).toBe('2026-06-24');
  });

  // The prod bug: a weekday equal to TODAY's weekday resolves to TODAY (next occurrence
  // includes today), not next week. ctx.now is Sat 2026-06-20 → 'sob' resolves to today,
  // and the result flags today:true so the model can catch a "meant next Saturday" mistake.
  it('resolves a weekday matching today to today and flags today:true (create)', async () => {
    const r = await setPlanDayTool.execute({ target: 'sob', type: 'work', planned: validPlanned }, ctx);
    expect(r).toMatchObject({ ok: true, date: '2026-06-20', weekday: 'Sob', today: true });
    expect((inserts[0] as { plannedDate: string }).plannedDate).toBe('2026-06-20');
  });

  it('resolves relative specs (jutro / +N) and persists that date (create)', async () => {
    await setPlanDayTool.execute({ target: 'jutro', type: 'work', planned: validPlanned }, ctx);
    expect((inserts[0] as { plannedDate: string }).plannedDate).toBe('2026-06-21');

    await setPlanDayTool.execute({ target: '+5', type: 'work', planned: validPlanned }, ctx);
    expect((inserts[1] as { plannedDate: string }).plannedDate).toBe('2026-06-25');
  });

  it('passes a literal YYYY-MM-DD through unchanged (create)', async () => {
    await setPlanDayTool.execute({ target: '2026-09-01', type: 'work', planned: validPlanned }, ctx);
    expect((inserts[0] as { plannedDate: string }).plannedDate).toBe('2026-09-01');
  });

  it('falls back to new Date() when ctx.now is absent (live execution clock)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-20T10:00:00Z'));
    try {
      await setPlanDayTool.execute(
        { target: 'śr', type: 'work', planned: validPlanned },
        { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
      );
      expect((inserts[0] as { plannedDate: string }).plannedDate).toBe('2026-06-24');
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects an unresolvable target spec with a YYYY-MM-DD-mentioning error', async () => {
    await expect(
      setPlanDayTool.execute({ target: '22-05-2026', type: 'work', planned: validPlanned }, ctx),
    ).rejects.toThrow(/YYYY-MM-DD/);
    expect(inserts.length).toBe(0);
  });

  // Editing by date: the model naturally addresses a day by its date; a YYYY-MM-DD target
  // must resolve to that day's item. Decoy on another date proves it queried plannedDate.
  it('resolves an existing item by a YYYY-MM-DD date (edit)', async () => {
    planItemsRows = [
      { id: 'pi-other', goalId: 'g1', plannedDate: '2026-06-17', type: 'work', planned: validPlanned, status: 'planned', actual: null },
      { id: 'pi-1', goalId: 'g1', plannedDate: '2026-06-18', type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    await setPlanDayTool.execute(
      { target: '2026-06-18', planned: { ...validPlanned, coach_notes: 'lżej dziś' } },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(updates.length).toBe(1);
    expect((updates[0]!.set as { planned: { coach_notes?: string } }).planned.coach_notes).toBe('lżej dziś');
  });

  // Editing by weekday: śr resolves to its next occurrence ≥ today (from Sat 2026-06-20 →
  // 2026-06-24); the decoy on another day proves it resolved the weekday's date.
  it('resolves an existing item by a weekday spec against ctx.now (edit)', async () => {
    planItemsRows = [
      { id: 'pi-decoy', goalId: 'g1', plannedDate: '2026-06-25', type: 'work', planned: validPlanned, status: 'planned', actual: null },
      { id: 'pi-wed', goalId: 'g1', plannedDate: '2026-06-24', type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    await setPlanDayTool.execute(
      { target: 'śr', planned: { ...validPlanned, coach_notes: 'środa' } },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat', now: new Date('2026-06-20T10:00:00Z') },
    );
    expect(updates.length).toBe(1);
    expect((updates[0]!.set as { planned: { coach_notes?: string } }).planned.coach_notes).toBe('środa');
  });

  it('resolves an existing item by a relative spec (jutro) against ctx.now (edit)', async () => {
    planItemsRows = [
      { id: 'pi-sun', goalId: 'g1', plannedDate: '2026-06-21', type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    await setPlanDayTool.execute(
      { target: 'jutro', coach_notes: 'tylko notatka' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat', now: new Date('2026-06-20T10:00:00Z') },
    );
    expect(updates.length).toBe(1);
  });

  it('resolves an existing item by its uuid (edit)', async () => {
    planItemsRows = [
      { id: UUID, goalId: 'g1', plannedDate: '2026-06-22', type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    await setPlanDayTool.execute(
      { target: UUID, coach_notes: 'po uuid' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(updates.length).toBe(1);
    expect((updates[0]!.set as { planned: { coach_notes?: string } }).planned.coach_notes).toBe('po uuid');
  });
});

// F5: the model addresses days by weekday/relative spec; set_plan_day resolves them to a
// concrete YYYY-MM-DD server-side so the model never does the arithmetic.
describe('resolvePlannedDate', () => {
  // 2026-06-20 12:00 Warsaw (Saturday). Forward 7-day window: 2026-06-20 → 2026-06-26.
  const now = new Date('2026-06-20T10:00:00Z');

  it('passes a literal YYYY-MM-DD through unchanged', () => {
    expect(resolvePlannedDate('2026-07-01', now)).toBe('2026-07-01');
  });

  // The bug fix: a weekday resolves to its NEXT occurrence ≥ today, never a past date.
  it('resolves a Polish weekday to its next occurrence from today (never the past)', () => {
    expect(resolvePlannedDate('śr', now)).toBe('2026-06-24');
    expect(resolvePlannedDate('pon', now)).toBe('2026-06-22');
    expect(resolvePlannedDate('nd', now)).toBe('2026-06-21');
  });

  it('resolves a weekday matching today to today', () => {
    expect(resolvePlannedDate('sob', now)).toBe('2026-06-20');
    expect(resolvePlannedDate('sobota', now)).toBe('2026-06-20');
    expect(resolvePlannedDate('saturday', now)).toBe('2026-06-20');
  });

  it('is case- and diacritic-insensitive and accepts full + English weekday names', () => {
    expect(resolvePlannedDate('SR', now)).toBe('2026-06-24');
    expect(resolvePlannedDate('sroda', now)).toBe('2026-06-24');
    expect(resolvePlannedDate('Środa', now)).toBe('2026-06-24');
    expect(resolvePlannedDate('wednesday', now)).toBe('2026-06-24');
    expect(resolvePlannedDate('Piątek', now)).toBe('2026-06-26');
  });

  it('resolves relative specs against "now"', () => {
    expect(resolvePlannedDate('dziś', now)).toBe('2026-06-20');
    expect(resolvePlannedDate('dzisiaj', now)).toBe('2026-06-20');
    expect(resolvePlannedDate('today', now)).toBe('2026-06-20');
    expect(resolvePlannedDate('jutro', now)).toBe('2026-06-21');
    expect(resolvePlannedDate('pojutrze', now)).toBe('2026-06-22');
    expect(resolvePlannedDate('+3', now)).toBe('2026-06-23');
    expect(resolvePlannedDate('+0', now)).toBe('2026-06-20');
  });

  it('uses the user-local day, not the UTC day, for "today"', () => {
    expect(resolvePlannedDate('dziś', new Date('2026-06-20T22:30:00Z'))).toBe('2026-06-21');
  });

  it('returns null for an unrecognized spec', () => {
    expect(resolvePlannedDate('22-05-2026', now)).toBeNull();
    expect(resolvePlannedDate('someday', now)).toBeNull();
    expect(resolvePlannedDate('', now)).toBeNull();
  });
});

describe('delete_plan_item', () => {
  it('refuses without active goal', async () => {
    await expect(
      deletePlanItemTool.execute({ id: '22222222-2222-4222-8222-222222222222' }, { userId: 'u1', invocationContext: 'chat' }),
    ).rejects.toThrow();
  });

  it('refuses when item is done', async () => {
    planItemsRows = [
      { id: UUID, goalId: 'g1', plannedDate: '2026-05-22', type: 'work', planned: validPlanned, status: 'done', actual: {} },
    ];
    await expect(
      deletePlanItemTool.execute({ id: UUID }, { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' }),
    ).rejects.toThrow(/done/i);
  });

  it('deletes when item is planned', async () => {
    planItemsRows = [
      { id: UUID, goalId: 'g1', plannedDate: '2026-05-22', type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    const r = await deletePlanItemTool.execute(
      { id: UUID },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat', now: new Date('2026-05-20T10:00:00Z') },
    );
    // delete echoes the deleted day's date + weekday (2026-05-22 = Pt).
    expect(r).toMatchObject({ ok: true, date: '2026-05-22', weekday: 'Pt', today: false });
    expect(deletes.length).toBe(1);
  });

  it('resolves the item by a YYYY-MM-DD date', async () => {
    planItemsRows = [
      { id: 'pi-1', goalId: 'g1', plannedDate: '2026-06-18', type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    await deletePlanItemTool.execute({ id: '2026-06-18' }, { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' });
    expect(deletes.length).toBe(1);
  });

  // B2: delete_plan_item accepts a weekday/relative spec too, resolved against ctx.now
  // (forward window). śr resolves to its next occurrence ≥ today: from Sat 2026-06-20 that's
  // 2026-06-24; the decoy on another day proves it resolved the weekday's date.
  it('resolves the item by a weekday spec (against ctx.now)', async () => {
    planItemsRows = [
      { id: 'pi-decoy', goalId: 'g1', plannedDate: '2026-06-25', type: 'work', planned: validPlanned, status: 'planned', actual: null },
      { id: 'pi-wed', goalId: 'g1', plannedDate: '2026-06-24', type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    await deletePlanItemTool.execute(
      { id: 'śr' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat', now: new Date('2026-06-20T10:00:00Z') },
    );
    expect(deletes.length).toBe(1);
  });

  it('rejects an id that is neither a uuid nor a resolvable date spec', async () => {
    await expect(
      deletePlanItemTool.execute({ id: 'garbage' }, { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' }),
    ).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// query_plan_items — single-item (by id/date), filtered list, ordering, exercise filter
// ---------------------------------------------------------------------------
describe('query_plan_items', () => {
  it('refuses without active goal', async () => {
    await expect(
      queryPlanItemsTool.execute({}, { userId: 'u1', invocationContext: 'chat' }),
    ).rejects.toThrow(/active goal/);
  });

  it('returns [row] when fetching a single item by uuid the active goal owns', async () => {
    planItemsRows = [
      { id: UUID, goalId: 'g1', plannedDate: '2026-05-22', type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    const r = (await queryPlanItemsTool.execute(
      { id: UUID },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    )) as Array<{ id: string }>;
    expect(r).toHaveLength(1);
    expect(r[0]!.id).toBe(UUID);
  });

  it('returns [] (does not throw) when the id matches no item', async () => {
    planItemsRows = [];
    const r = await queryPlanItemsTool.execute(
      { id: UUID },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toEqual([]);
  });

  it('returns [] when the item is owned by another goal', async () => {
    planItemsRows = [
      { id: UUID, goalId: 'OTHER', plannedDate: '2026-05-22', type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    const r = await queryPlanItemsTool.execute(
      { id: UUID },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(r).toEqual([]);
  });

  // Decoy on another date proves the by-date lookup queried plannedDate, not id.
  it('resolves a single item by a YYYY-MM-DD date', async () => {
    planItemsRows = [
      { id: 'pi-other', goalId: 'g1', plannedDate: '2026-06-17', type: 'work', planned: validPlanned, status: 'planned', actual: null },
      { id: 'pi-1', goalId: 'g1', plannedDate: '2026-06-18', type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    const r = (await queryPlanItemsTool.execute(
      { id: '2026-06-18' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    )) as Array<{ id: string }>;
    expect(r).toHaveLength(1);
    expect(r[0]!.id).toBe('pi-1');
  });

  it('returns rows for a date range, ordered ascending (chronological)', async () => {
    planItemsRows = [
      { id: 'pi-1', goalId: 'g1', plannedDate: '2026-05-10', type: 'work', planned: validPlanned, status: 'planned', actual: null },
      { id: 'pi-2', goalId: 'g1', plannedDate: '2026-05-20', type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    const r = (await queryPlanItemsTool.execute(
      { date_from: '2026-05-01', date_to: '2026-05-31' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    )) as Array<{ id: string }>;
    expect(r.map((x) => x.id)).toEqual(['pi-1', 'pi-2']);
    // A date range reads chronologically: the tool asks the DB for ascending order.
    expect(orderCalls).toEqual([{ dir: 'asc', col: planItems.plannedDate }]);
  });

  it('orders an open-ended query newest-first (descending)', async () => {
    planItemsRows = [
      { id: 'pi-2', goalId: 'g1', plannedDate: '2026-05-20', type: 'work', planned: validPlanned, status: 'done', actual: { blocks: [] } },
    ];
    const r = await queryPlanItemsTool.execute(
      { status: 'done', limit: 5 },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    );
    expect(Array.isArray(r)).toBe(true);
    // No date range → newest-first, so `{ status:'done', limit:N }` yields the last N sessions.
    expect(orderCalls).toEqual([{ dir: 'desc', col: planItems.plannedDate }]);
  });

  // exercise_name post-filters rows whose PLANNED or ACTUAL blocks contain that exercise.
  it('keeps only items whose planned OR actual blocks contain the exercise_name', async () => {
    const inPlanned = {
      id: 'pi-planned',
      goalId: 'g1',
      plannedDate: '2026-05-10',
      type: 'work',
      planned: { title: 'A', blocks: [{ name: 'B', exercises: [{ exercise_name: 'podciąganie', target: {} }] }], estimated_duration_min: 30 },
      status: 'planned',
      actual: null,
    };
    const inActual = {
      id: 'pi-actual',
      goalId: 'g1',
      plannedDate: '2026-05-11',
      type: 'work',
      planned: { title: 'A', blocks: [{ name: 'B', exercises: [{ exercise_name: 'przysiad', target: {} }] }], estimated_duration_min: 30 },
      status: 'done',
      actual: { blocks: [{ name: 'B', exercises: [{ exercise_name: 'podciąganie', sets: [] }] }] },
    };
    const noMatch = {
      id: 'pi-none',
      goalId: 'g1',
      plannedDate: '2026-05-12',
      type: 'work',
      planned: { title: 'A', blocks: [{ name: 'B', exercises: [{ exercise_name: 'przysiad', target: {} }] }], estimated_duration_min: 30 },
      status: 'planned',
      actual: null,
    };
    planItemsRows = [inPlanned, inActual, noMatch];
    const r = (await queryPlanItemsTool.execute(
      { exercise_name: 'podciąganie' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
    )) as Array<{ id: string }>;
    expect(r.map((x) => x.id).sort()).toEqual(['pi-actual', 'pi-planned']);
  });

  it('rejects an id that is neither a uuid nor a resolvable date spec', async () => {
    await expect(
      queryPlanItemsTool.execute({ id: 'nope' }, { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' }),
    ).rejects.toThrow();
  });

  // limit: optional at the schema level (the execute() default — 50 open-ended, higher for a
  // bounded range — is applied at runtime, but the mock returns rows verbatim so it's not
  // observable here). Bounds 1..100 and numeric-string coercion are the schema contract.
  it('leaves limit optional and bounds/coerces an explicit value', () => {
    expect(QueryPlanItemsInputSchema.parse({}).limit).toBeUndefined();
    expect(QueryPlanItemsInputSchema.parse({ limit: '5' }).limit).toBe(5);
    expect(QueryPlanItemsInputSchema.safeParse({ limit: 101 }).success).toBe(false);
    expect(QueryPlanItemsInputSchema.safeParse({ limit: 0 }).success).toBe(false);
  });
});
