import { and, eq, gte, lte } from 'drizzle-orm';
import { getTranslations } from 'next-intl/server';
import { db } from '@/server/db/client';
import { planItems } from '@/server/db/schema';
import { requireOnboarded } from '@/server/auth-gate';
import { listDaySummaries } from '@/server/db/queries';
import { resolveExerciseVideos } from '@/server/exercises/resolve';
import { PlanWeekGrid, type PlanGridItem } from '@/ui/plan/PlanWeekGrid';
import { todayLocalIso } from '@/lib/format';
import type { PlannedPayload, ActualPayload } from '@/server/agent/shapes';
import { addDays, mondayOf } from '@/lib/ymd';

const WEEKS_BEFORE = 2;
const WEEKS_TOTAL = 6;

export const dynamic = 'force-dynamic';

export default async function PlanPage() {
  const { selectedGoalId } = await requireOnboarded();
  const t = await getTranslations('Plan');

  const today = todayLocalIso();
  const start = addDays(mondayOf(today), -7 * WEEKS_BEFORE);
  const end = addDays(mondayOf(today), 7 * (WEEKS_TOTAL - WEEKS_BEFORE) - 1);

  const [rows, summaries] = await Promise.all([
    db
      .select()
      .from(planItems)
      .where(
        and(
          eq(planItems.goalId, selectedGoalId),
          gte(planItems.plannedDate, start),
          lte(planItems.plannedDate, end),
        ),
      )
      .orderBy(planItems.plannedDate),
    listDaySummaries(selectedGoalId, start, end),
  ]);

  const items: PlanGridItem[] = rows.map((r) => ({
    id: r.id,
    plannedDate: r.plannedDate,
    type: r.type,
    status: r.status,
    planned: r.planned as PlannedPayload,
    actual: r.actual as ActualPayload | null,
  }));

  const summariesByDate: Record<string, string> = Object.fromEntries(
    summaries.map((s) => [s.date, s.content]),
  );

  const videos = await resolveExerciseVideos(items.map((it) => it.planned));

  return (
    <section>
      <h1 className="sr-only">{t('title')}</h1>
      <PlanWeekGrid
        today={today}
        weeks={WEEKS_TOTAL}
        weeksBefore={WEEKS_BEFORE}
        items={items}
        summariesByDate={summariesByDate}
        videos={videos}
      />
    </section>
  );
}
