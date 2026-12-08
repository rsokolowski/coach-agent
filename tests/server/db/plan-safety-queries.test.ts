// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Call-ordered result queue (the goal-queries.test.ts pattern). Both queries resolve
// their chain at `.orderBy()` (getPriorExerciseLoads) or `.where()` (the count). We drive
// behavior by queuing the row-set each successive resolving call returns, in call order.
const results = vi.hoisted(() => ({ queue: [] as unknown[][] }));

vi.mock('@/server/db/client', () => {
  const next = () => Promise.resolve(results.queue.shift() ?? []);
  // `where` is chainable to `.orderBy()` AND directly awaitable (the count query awaits
  // `.where()` straight, consuming one queued row-set).
  const where = vi.fn(() => ({
    orderBy: vi.fn(next),
    then: (...a: Parameters<Promise<unknown[]>['then']>) => next().then(...a),
  }));
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));
  return { db: { select } };
});

import { getPriorExerciseLoads, countTrainingDaysInWeek } from '@/server/db/queries';

beforeEach(() => {
  results.queue.length = 0;
});

describe('getPriorExerciseLoads', () => {
  it('prefers logged actual over planned within a row, keyed under the planned slug', async () => {
    // Newest-first rows. The newest row's actual logs squat WITHOUT a slug (actual
    // exercises carry none). We map the row's planned exercise_name→slug ('Przysiad'→'squat')
    // and key the actual load under 'squat' = max set weight 60. The row's planned squat
    // (62) does NOT overwrite it — actual is walked first and first-seen-wins. So a
    // slug-bearing candidate ('squat') matches the LOGGED truth (60), not the planned target.
    results.queue.push([
      {
        actual: {
          blocks: [
            { name: 'A', exercises: [{ exercise_name: 'Przysiad', sets: [{ weight_kg: 55 }, { weight_kg: 60 }] }] },
          ],
        },
        planned: {
          blocks: [
            { name: 'A', exercises: [{ exercise_name: 'Przysiad', exercise_slug: 'squat', target: { weight_kg: 62 } }] },
          ],
        },
      },
      {
        actual: null,
        planned: {
          blocks: [
            // Older planned squat (40) must NOT overwrite the newest 'squat' (60 from actual).
            { name: 'A', exercises: [{ exercise_name: 'Przysiad', exercise_slug: 'squat', target: { weight_kg: 40 } }] },
            { name: 'B', exercises: [{ exercise_name: 'Wyciskanie', exercise_slug: 'bench', target: { weight_kg: 50 } }] },
          ],
        },
      },
    ]);
    const loads = await getPriorExerciseLoads('g1', '2026-06-20');
    expect(loads['squat']).toBe(60); // logged actual, keyed under the planned slug; 62/40 ignored
    expect(loads['Przysiad']).toBeUndefined(); // NOT orphaned under the name key
    expect(loads['bench']).toBe(50); // only ever planned
  });

  // The core of the actual-vs-planned keying fix: a candidate that carries a slug must see
  // the LOGGED actual load (not the stale planned target) for the same movement — even
  // though the actual payload itself has no slug.
  it('keys an actual load under the planned slug so a slug-bearing candidate matches logged truth', async () => {
    results.queue.push([
      {
        actual: {
          blocks: [{ name: 'A', exercises: [{ exercise_name: 'Przysiad', sets: [{ weight_kg: 100 }] }] }],
        },
        planned: {
          blocks: [{ name: 'A', exercises: [{ exercise_name: 'Przysiad', exercise_slug: 'squat', target: { weight_kg: 20 } }] }],
        },
      },
    ]);
    const loads = await getPriorExerciseLoads('g1', '2026-06-20');
    // Without the fix this would be 20 (the planned target), falsely flagging a 110kg plan.
    expect(loads['squat']).toBe(100);
  });

  it('keeps the FIRST (most recent) numeric load when a key recurs, ignoring older rows', async () => {
    results.queue.push([
      { actual: null, planned: { blocks: [{ name: 'A', exercises: [{ exercise_name: 'Martwy ciąg', exercise_slug: 'deadlift', target: { weight_kg: 100 } }] }] } },
      { actual: null, planned: { blocks: [{ name: 'A', exercises: [{ exercise_name: 'Martwy ciąg', exercise_slug: 'deadlift', target: { weight_kg: 80 } }] }] } },
    ]);
    const loads = await getPriorExerciseLoads('g1', '2026-06-20');
    expect(loads['deadlift']).toBe(100); // newest, not the older 80
  });

  it("ignores 'BW' and missing weight_kg (no usable prior baseline)", async () => {
    results.queue.push([
      {
        actual: null,
        planned: {
          blocks: [
            {
              name: 'A',
              exercises: [
                { exercise_name: 'Pompki', exercise_slug: 'push-up', target: { weight_kg: 'BW' } },
                { exercise_name: 'Plank', exercise_slug: 'plank', target: { duration_sec: 60 } }, // no weight_kg
                { exercise_name: 'Przysiad', exercise_slug: 'squat', target: { weight_kg: 70 } },
              ],
            },
          ],
        },
      },
    ]);
    const loads = await getPriorExerciseLoads('g1', '2026-06-20');
    expect(loads['push-up']).toBeUndefined(); // 'BW' → not a usable prior
    expect(loads['plank']).toBeUndefined(); // absent weight → skipped
    expect(loads['squat']).toBe(70);
  });

  it('uses the max for a {min,max} planned weight range (matches loadOfTarget)', async () => {
    results.queue.push([
      { actual: null, planned: { blocks: [{ name: 'A', exercises: [{ exercise_name: 'X', exercise_slug: 'ohp', target: { weight_kg: { min: 30, max: 35 } } }] }] } },
    ]);
    const loads = await getPriorExerciseLoads('g1', '2026-06-20');
    expect(loads['ohp']).toBe(35);
  });

  it('returns an empty map when there are no prior rows', async () => {
    results.queue.push([]);
    expect(await getPriorExerciseLoads('g1', '2026-06-20')).toEqual({});
  });
});

describe('countTrainingDaysInWeek', () => {
  // The query EXCLUDES the candidate date and counts distinct training-type plannedDates
  // in the Mon-Sun week. The mock returns whatever rows we queue; we assert the count it
  // derives. (The Mon-Sun bound + the type filter live in SQL; here we verify the JS
  // distinct-day reduction.)
  // Rows use the `d` key — the aliased select projection (`{ d: planItems.plannedDate }`)
  // the real query returns; the mock can't simulate Drizzle's alias, so the test data
  // mirrors the projected shape.
  it('counts distinct training-day dates (rest days never reach the query result)', async () => {
    // Two distinct training dates returned by the (date-bounded, type-filtered) query.
    results.queue.push([{ d: '2026-06-22' }, { d: '2026-06-24' }]);
    expect(await countTrainingDaysInWeek('g1', '2026-06-23')).toBe(2);
  });

  it('returns 0 when the week holds no other training days', async () => {
    results.queue.push([]);
    expect(await countTrainingDaysInWeek('g1', '2026-06-23')).toBe(0);
  });

  it('counts each date once even if the query returns duplicates', async () => {
    results.queue.push([{ d: '2026-06-22' }, { d: '2026-06-22' }, { d: '2026-06-24' }]);
    expect(await countTrainingDaysInWeek('g1', '2026-06-23')).toBe(2);
  });
});
