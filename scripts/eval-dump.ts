// Dump the judging artifact bundle for one flash-lite eval run as JSON: the goal workbook
// markdown (primary), all plan items, the full chat transcript, and per-user llm_calls cost.
//
// Run:
//   DATABASE_URL=postgres://app:dev@localhost:15433/fitness \
//   pnpm exec tsx scripts/eval-dump.ts --email persona@flashlite.local

import { db } from '@/server/db/client';
import { users, planItems, chatMessages, llmCalls, goalWorkbook } from '@/server/db/schema';
import { getActiveGoal } from '@/server/db/queries';
import { asc, eq } from 'drizzle-orm';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const email = (arg('email') ?? '').toLowerCase();
  if (!email) throw new Error('missing --email');
  const row = (await db.select().from(users).where(eq(users.email, email)).limit(1))[0];
  if (!row) throw new Error(`user ${email} not found`);
  const active = await getActiveGoal(row.id);
  const goalId = active?.id ?? null;

  const workbook = goalId
    ? (
        await db
          .select({ md: goalWorkbook.markdown, updatedAt: goalWorkbook.updatedAt })
          .from(goalWorkbook)
          .where(eq(goalWorkbook.goalId, goalId))
          .limit(1)
      )[0] ?? null
    : null;

  const plan = goalId
    ? await db
        .select({
          date: planItems.plannedDate,
          status: planItems.status,
          planned: planItems.planned,
          actual: planItems.actual,
          updatedAt: planItems.updatedAt,
        })
        .from(planItems)
        .where(eq(planItems.goalId, goalId))
        .orderBy(asc(planItems.plannedDate))
    : [];

  const transcript = await db
    .select({
      role: chatMessages.role,
      source: chatMessages.source,
      content: chatMessages.content,
      createdAt: chatMessages.createdAt,
    })
    .from(chatMessages)
    .where(eq(chatMessages.userId, row.id))
    .orderBy(asc(chatMessages.createdAt));

  const calls = await db
    .select({
      model: llmCalls.model,
      inTok: llmCalls.inTokens,
      outTok: llmCalls.outTokens,
      cost: llmCalls.costUsd,
    })
    .from(llmCalls)
    .where(eq(llmCalls.userId, row.id));
  let total = 0;
  const byModel = new Map<string, { calls: number; cost: number }>();
  for (const c of calls) {
    const m = c.model ?? '(null)';
    const agg = byModel.get(m) ?? { calls: 0, cost: 0 };
    agg.calls += 1;
    const cost = Number(c.cost ?? 0);
    agg.cost += cost;
    total += cost;
    byModel.set(m, agg);
  }

  console.log(
    JSON.stringify(
      {
        email,
        goalId,
        workbookMarkdown: workbook?.md ?? null,
        workbookUpdatedAt: workbook?.updatedAt ?? null,
        plan,
        transcript,
        cost: { total, callCount: calls.length, byModel: Object.fromEntries(byModel) },
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

main().catch((e) => {
  console.error('eval-dump fatal:', e);
  process.exit(1);
});
