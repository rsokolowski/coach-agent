// Dev-only helper for Playwright e2e: inserts a `plan_item` for the user's active goal,
// dated `daysAgo` days before today (Europe/Warsaw; default today), so a test can drive the
// log-session flow without going through agent-generated planning. `done: true` seeds an
// already-logged item (status 'done' + actual) — the precondition for the standalone
// close-retry card. Gated by auth.devLogin so production responds 404.

import { and, eq, sql } from 'drizzle-orm';
import { auth } from '@/server/auth';
import { db } from '@/server/db/client';
import { exerciseVideos, planItems } from '@/server/db/schema';
import { getActiveGoal } from '@/server/db/queries';
import { todayLocalIso } from '@/lib/format';
import { getConfig } from '@/server/config';

export const runtime = 'nodejs';

// Dedicated slug for the e2e seed so the upsert never clobbers the REAL `podciaganie`
// row (researched) in the dev DB. The seeded plan item carries
// exercise_slug=E2E_SLUG, so /today resolution computes effectiveSlug(E2E_SLUG, ...) =
// E2E_SLUG and hits this row, never the real `podciaganie`. exercise_name stays
// 'podciąganie' so existing e2e selectors keep matching.
const E2E_SLUG = 'podciaganie-e2e';
const SEED_TITLE = 'Heavy Pull (mock)';

export async function POST(req: Request) {
  if (!getConfig().auth.devLogin) {
    return new Response('Disabled', { status: 404 });
  }
  const session = await auth();
  if (!session?.user?.id) return new Response('Unauthorized', { status: 401 });
  const active = await getActiveGoal(session.user.id);
  if (!active) return new Response('No active goal', { status: 409 });

  const body = (await req.json().catch(() => null)) as
    | { withVideo?: boolean; daysAgo?: number; daysAhead?: number; done?: boolean }
    | null;
  const done = body?.done === true;

  // Date offset: `daysAhead` future-dates the item (for the upcoming-view e2e) and takes
  // precedence over `daysAgo`, bypassing the past-only clamp; otherwise fall back to the
  // existing past-dated `daysAgo` behavior (default today). Both validated the same way.
  const rawDaysAgo = Number(body?.daysAgo);
  const daysAgo = Number.isFinite(rawDaysAgo) ? Math.max(0, Math.floor(rawDaysAgo)) : 0;
  const rawDaysAhead = Number(body?.daysAhead);
  const daysAhead = Number.isFinite(rawDaysAhead) ? Math.max(0, Math.floor(rawDaysAhead)) : null;
  const offsetDays = daysAhead != null ? daysAhead : -daysAgo;
  const seedDate = new Date(`${todayLocalIso()}T00:00:00Z`);
  seedDate.setUTCDate(seedDate.getUTCDate() + offsetDays);
  const seedIso = seedDate.toISOString().slice(0, 10);

  if (body?.withVideo) {
    // Upsert a `done` exercise_videos row (GLOBAL, slug-keyed) with a deterministic
    // video so the e2e can assert on a known technique-video link. Keyed under
    // E2E_SLUG so it never overwrites the real `podciaganie` row. There's no ordering
    // constraint or race here: this route inserts planItems RAW, and the research
    // trigger lives only in the agent plan tools — a raw insert here never enqueues
    // research, so nothing can clobber this seeded row.
    await db
      .insert(exerciseVideos)
      .values({
        slug: E2E_SLUG,
        namePl: 'podciąganie (e2e)',
        videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        videoTitle: 'Mock technique video',
        videoAuthor: 'Mock channel',
        demoStartSec: 42,
        researchStatus: 'done',
      })
      .onConflictDoUpdate({
        target: [exerciseVideos.slug],
        set: {
          videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
          demoStartSec: 42,
          researchStatus: 'done',
        },
      });
  }

  // The e2e admin user persists across runs; without cleanup each run stacks another
  // seeded item on /today and strict-mode locators start matching duplicates.
  await db
    .delete(planItems)
    .where(
      and(
        eq(planItems.goalId, active.id),
        eq(planItems.plannedDate, seedIso),
        sql`${planItems.planned}->>'title' = ${SEED_TITLE}`
      )
    );

  const inserted = await db
    .insert(planItems)
    .values({
      goalId: active.id,
      plannedDate: seedIso,
      type: 'work',
      status: done ? 'done' : 'planned',
      completedAt: done ? new Date() : null,
      actual: done
        ? {
            blocks: [
              {
                name: 'Główna praca',
                exercises: [
                  { exercise_name: 'podciąganie', sets: [{ reps: 5 }, { reps: 5 }, { reps: 5 }] },
                ],
              },
            ],
          }
        : null,
      planned: {
        title: SEED_TITLE,
        blocks: [
          {
            name: 'Główna praca',
            exercises: [
              {
                exercise_name: 'podciąganie',
                exercise_slug: E2E_SLUG,
                target: {
                  sets: 3,
                  reps: 5,
                  weight_kg: 12,
                  rest_sec: 180,
                  notes: '[MOCK] Tempo 1-0-3-0, pełny zwis na dole.',
                },
              },
            ],
          },
        ],
        estimated_duration_min: 30,
        warmup: { duration_min: 10, notes: '[MOCK] Nadgarstki, krążenia ramion, gumy.' },
        cooldown: { duration_min: 5, notes: '[MOCK] Wiszenie bierne, rozciąganie przedramion.' },
      },
    })
    .returning({ id: planItems.id });

  return Response.json({ ok: true, plan_item_id: inserted[0]?.id, date: seedIso });
}
