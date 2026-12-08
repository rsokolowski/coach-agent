/**
 * REAL-Postgres integration test for listUnclosedDays' training-type filter.
 *
 * "Unclosed" must mean "an unreported TRAINING day" — a past `rest` day with no
 * day_summary is NOT something the user needs to close, so it must never surface in the
 * /today banner, the agent's [UNCLOSED_DAYS] block, or the comeback opener count. This
 * mirrors findUnreportedTraining's PLAN_ITEM_TRAINING_TYPES filter (the nag already
 * excludes rest). The behavior lives in the SQL WHERE clause, so it can only be proven
 * against a real Postgres (globalSetup), not the mocked-db unit suite.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';

import { db } from '@/server/db/client';
import { daySummaries, goals, planItems } from '@/server/db/schema';
import { listUnclosedDays } from '@/server/db/queries';

const TODAY = '2026-06-28';

async function createUser(): Promise<string> {
  const id = crypto.randomUUID();
  await db.execute(sql`INSERT INTO "user" (id, email) VALUES (${id}, ${`itest-${id}@example.test`})`);
  return id;
}

async function createActiveGoal(userId: string): Promise<string> {
  const [g] = await db
    .insert(goals)
    .values({ userId, name: 'Mój cel', status: 'active' })
    .returning({ id: goals.id });
  return g!.id;
}

async function addPlanItem(goalId: string, plannedDate: string, type: string): Promise<void> {
  await db.insert(planItems).values({ goalId, plannedDate, type, planned: { title: type } });
}

beforeEach(async () => {
  await db.execute(sql`TRUNCATE day_summaries, plan_items, goals RESTART IDENTITY CASCADE`);
});

describe('listUnclosedDays — training-type filter (real PG)', () => {
  it('excludes a past rest day but includes past training days', async () => {
    const userId = await createUser();
    const goalId = await createActiveGoal(userId);
    await addPlanItem(goalId, '2026-06-24', 'work'); // training → unclosed
    await addPlanItem(goalId, '2026-06-25', 'rest'); // rest → NOT unclosed
    await addPlanItem(goalId, '2026-06-26', 'mobility'); // training → unclosed

    const rows = await listUnclosedDays(goalId, TODAY);

    expect(rows.map((r) => r.plannedDate).sort()).toEqual(['2026-06-24', '2026-06-26']);
    expect(rows.some((r) => r.type === 'rest')).toBe(false);
  });

  it('still excludes a closed (day_summaries-backed) training day', async () => {
    const userId = await createUser();
    const goalId = await createActiveGoal(userId);
    await addPlanItem(goalId, '2026-06-24', 'work');
    await db.insert(daySummaries).values({ userId, goalId, date: '2026-06-24', content: 'zamknięte' });

    const rows = await listUnclosedDays(goalId, TODAY);

    expect(rows).toHaveLength(0);
  });
});
