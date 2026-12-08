'use client';

import { useTranslations } from 'next-intl';
import { PlanItemReadonly, type PlanItemReadonlyRow } from '@/ui/plan/PlanItemReadonly';
import type { ExerciseVideoInfo } from './TodayList';
import { daysBetweenIso } from '@/lib/format';

// Shown on /today when nothing is planned today but a future training day exists. A read-only
// preview of the next session so the screen is never a dead-end right after the plan is created
// (the onboarding plan usually starts tomorrow, not today). Reuses the /plan read-only renderer.
export function UpcomingView({
  item,
  videos,
  date,
  today,
}: {
  item: PlanItemReadonlyRow;
  videos?: Record<string, ExerciseVideoInfo>;
  date: string;
  today: string;
}) {
  const t = useTranslations('Today');
  const weekday = new Intl.DateTimeFormat('pl-PL', { weekday: 'long', timeZone: 'UTC' }).format(
    new Date(`${date}T00:00:00Z`),
  );
  const when = t('upcomingRelative', { days: daysBetweenIso(today, date) });
  return (
    <div className="flex flex-col gap-3">
      <div className="rounded-2xl border border-sky-500/20 bg-sky-500/5 px-4 py-3 text-sm text-sky-200">
        {t('upcomingBanner', { day: weekday, when })}
      </div>
      <PlanItemReadonly item={item} videos={videos} />
    </div>
  );
}
