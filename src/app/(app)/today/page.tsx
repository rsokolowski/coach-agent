import { and, eq } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { planItems } from '@/server/db/schema';
import { requireOnboarded } from '@/server/auth-gate';
import {
  getDaySummary,
  listUnclosedDays,
  getNextTrainingDay,
  hasEverLoggedSet,
  hasEverClosedDay,
} from '@/server/db/queries';
import { getTranslations } from 'next-intl/server';
import { TodayClient, type PlanItemRow } from '@/ui/today';
import type { PlanItemReadonlyRow } from '@/ui/plan/PlanItemReadonly';
import { resolveExerciseVideos } from '@/server/exercises/resolve';
import { todayLocalIso } from '@/lib/format';
import type { PlannedPayload, ActualPayload } from '@/server/agent/shapes';

export default async function TodayPage({
  searchParams,
}: {
  searchParams: Promise<{ resumed?: string }>;
}) {
  const { userId, selectedGoalId } = await requireOnboarded();
  const todayIso = todayLocalIso();
  // Set by switchGoalAction's redirect when the user switched back to a paused goal.
  const resumed = (await searchParams).resumed === '1';

  // One-time first-run hints (hasEverLoggedSet / hasEverClosedDay): shown until the user has
  // logged a set / closed a day at least once (across any goal). Computed server-side so
  // returning users never see them. Folded into the main batch so they run concurrently with
  // the plan-item/summary/unclosed reads (one round-trip, not a serial extra one).
  const [rows, summary, unclosed, hasLogged, hasClosed] = await Promise.all([
    db
      .select()
      .from(planItems)
      .where(and(eq(planItems.goalId, selectedGoalId), eq(planItems.plannedDate, todayIso)))
      .orderBy(planItems.plannedDate),
    getDaySummary(selectedGoalId, todayIso),
    listUnclosedDays(selectedGoalId, todayIso),
    hasEverLoggedSet(userId),
    hasEverClosedDay(userId),
  ]);

  const items: PlanItemRow[] = rows.map((r) => ({
    id: r.id,
    type: r.type,
    status: r.status,
    planned: r.planned as PlannedPayload,
    // Always pass actual; PlanItemCard decides rendering (the logger only renders
    // for status === 'planned', so a draft actual still seeds the logger).
    actual: r.actual as ActualPayload | null,
  }));

  const unclosedDates = [...new Set(unclosed.map((u) => u.plannedDate))];
  const unclosedCount = unclosedDates.length;
  const unclosedEarliestLabel =
    unclosedCount > 0
      ? new Intl.DateTimeFormat('pl-PL', { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(
          new Date(`${unclosedDates[0]}T00:00:00Z`),
        )
      : undefined;

  // Only look ahead when today is empty. The next training day (skipping rest) becomes a
  // read-only preview so /today is never a dead-end right after the plan is created.
  const upcomingRowDb = items.length === 0 ? await getNextTrainingDay(selectedGoalId, todayIso) : null;
  const upcoming: PlanItemReadonlyRow | null = upcomingRowDb
    ? {
        id: upcomingRowDb.id,
        type: upcomingRowDb.type,
        status: upcomingRowDb.status,
        planned: upcomingRowDb.planned as PlannedPayload,
        actual: upcomingRowDb.actual as ActualPayload | null,
      }
    : null;
  const upcomingVideos = upcoming ? await resolveExerciseVideos([upcoming.planned]) : undefined;

  const videos = await resolveExerciseVideos(items.map((it) => it.planned));

  const t = await getTranslations('Today');

  return (
    <section className="pb-[var(--bottom-nav-clearance)]">
      <h1 className="sr-only">{t('title')}</h1>
      <TodayClient
        items={items}
        videos={videos}
        today={todayIso}
        daySummary={summary?.content ?? null}
        unclosedCount={unclosedCount}
        unclosedEarliestLabel={unclosedEarliestLabel}
        todayHasPlan={items.length > 0}
        resumed={resumed}
        upcoming={upcoming}
        upcomingVideos={upcomingVideos}
        upcomingDate={upcomingRowDb?.plannedDate}
        showAutosaveHint={!hasLogged}
        showCloseDayHint={!hasClosed}
      />
    </section>
  );
}
