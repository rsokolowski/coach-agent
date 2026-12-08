// Simulate the close_day background job in-process for one day of a flash-lite eval run.
// Marks the day's plan item(s) done with a plausible `actual`, then runs the close_day agent
// turn with `now` overridden to that date (mirrors scripts/eval-models.ts runCloseDay). MUST
// be invoked with the SAME flash-lite trainer env as the app so in-process runAgent uses
// gemini-3.1-flash-lite.
//
// Run:
//   DATABASE_URL=postgres://app:dev@localhost:15433/fitness \
//   LLM_PROVIDER=gemini GEMINI_MODEL=gemini-3.1-flash-lite GEMINI_API_KEY=$GEMINI_API_KEY \
//   TRAINER_THINKING_LEVEL=medium \
//   pnpm exec tsx scripts/eval-close-day.ts --email persona@flashlite.local [--date YYYY-MM-DD]

import { db } from '@/server/db/client';
import { users, planItems } from '@/server/db/schema';
import { getActiveGoal, listPlanItemsForDay, getDaySummary } from '@/server/db/queries';
import { runAgent } from '@/server/agent/loop';
import { buildCloseDayAgentInput } from '@/server/jobs/handlers/close-day';
import { PlannedPayloadSchema } from '@/server/agent/shapes';
import type { AgentEvent } from '@/server/agent/types';
import { asc, eq } from 'drizzle-orm';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

// Build a plausible `actual` from the day's `planned` block shape (verbatim from eval-models.ts).
function actualFromPlanned(planned: unknown): Record<string, unknown> | null {
  const parsed = PlannedPayloadSchema.safeParse(planned);
  if (!parsed.success) return null;
  const blocks = parsed.data.blocks.map((b) => ({
    name: b.name,
    exercises: b.exercises.map((ex) => ({
      exercise_name: ex.exercise_name,
      sets: [{ reps: 8, notes: 'wykonane' }],
    })),
  }));
  if (blocks.length === 0) return null;
  return { blocks, felt: 'good', user_notes: 'Trening wykonany zgodnie z planem.' };
}

async function consume(gen: AsyncIterable<AgentEvent>) {
  const toolUses: string[] = [];
  const toolErrors: { name: string; error: string }[] = [];
  for await (const ev of gen) {
    if (ev.type === 'tool_use') toolUses.push(ev.name);
    else if (ev.type === 'tool_result') {
      const r = ev.result as { error?: unknown } | null;
      if (r && typeof r === 'object' && 'error' in r && r.error) {
        toolErrors.push({ name: ev.name, error: String(r.error) });
      }
    } else if (ev.type === 'error') throw new Error(`agent error: ${ev.error}`);
  }
  return { toolUses, toolErrors };
}

async function main() {
  const email = (arg('email') ?? '').toLowerCase();
  if (!email) throw new Error('missing --email');
  const row = (await db.select().from(users).where(eq(users.email, email)).limit(1))[0];
  if (!row) throw new Error(`user ${email} not found`);
  const active = await getActiveGoal(row.id);
  if (!active) throw new Error('no active goal to close a day for');

  let date = arg('date');
  if (!date) {
    const earliest = (
      await db
        .select({ d: planItems.plannedDate })
        .from(planItems)
        .where(eq(planItems.goalId, active.id))
        .orderBy(asc(planItems.plannedDate))
        .limit(1)
    )[0];
    if (!earliest) throw new Error('no plan items to close');
    date = earliest.d;
  }

  // Simulate having trained: mark the day's item(s) done with a plausible actual.
  const items = await listPlanItemsForDay(active.id, date);
  let loggedActual = false;
  for (const item of items) {
    const actual = actualFromPlanned(item.planned);
    if (!actual) continue;
    await db
      .update(planItems)
      .set({ status: 'done', actual, completedAt: new Date(`${date}T18:00:00+02:00`) })
      .where(eq(planItems.id, item.id));
    loggedActual = true;
  }

  // A REAL uuid: chat_messages.source_job_id is uuid, so proactive_chat_message's insert casts
  // it — the old literal 'eval' threw "invalid input syntax for type uuid" and silently dropped
  // every close_day proactive message from the eval. One id per run also gives the tool's
  // re-claim-idempotency (onConflictDoNothing on source_job_id) something stable to dedupe on.
  const input = await buildCloseDayAgentInput({
    userId: row.id,
    goalId: active.id,
    jobId: crypto.randomUUID(),
    date,
  });
  input.now = new Date(`${date}T19:00:00+02:00`); // temporal context = the simulated day, 19:00 local
  const { toolUses, toolErrors } = await consume(runAgent(input));
  const summary = await getDaySummary(active.id, date);

  console.log(
    JSON.stringify({
      ok: true,
      date,
      loggedActual,
      toolUses,
      toolErrors,
      daySummaryWritten: summary != null,
      daySummaryText: summary?.content ?? null,
    }),
  );
  process.exit(0);
}

main().catch((e) => {
  console.error('eval-close-day fatal:', e);
  process.exit(1);
});
