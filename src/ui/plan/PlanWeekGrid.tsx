'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { PlanDayCell } from './PlanDayCell';
import { PlanDayDrawer } from './PlanDayDrawer';
import type { PlanItemReadonlyRow } from './PlanItemReadonly';
import type { ExerciseVideoInfo } from '@/ui/today';
import type { PlannedPayload, ActualPayload } from '@/server/agent/shapes';
import { addDays, mondayOf, parseYmd } from '@/lib/ymd';

export type PlanGridItem = {
  id: string;
  plannedDate: string;
  type: string;
  status: string;
  planned: PlannedPayload;
  actual?: ActualPayload | null;
};

const WD_SHORT = ['Pon', 'Wt', 'Śr', 'Czw', 'Pt', 'Sob', 'Nd'];

export function PlanWeekGrid({
  today,
  weeks,
  weeksBefore,
  items,
  summariesByDate,
  videos,
  scrollToCurrentWeek = true,
}: {
  today: string;
  weeks: number;
  weeksBefore: number;
  items: PlanGridItem[];
  summariesByDate?: Record<string, string>;
  videos?: Record<string, ExerciseVideoInfo>;
  // Off for the landing mockup: the grid is embedded deep in a long page with no
  // scrollable ancestor, so scrollIntoView would hijack the whole document scroll.
  scrollToCurrentWeek?: boolean;
}) {
  const t = useTranslations('Plan');
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const currentWeekRef = useRef<HTMLDivElement>(null);

  const firstMonday = useMemo(() => addDays(mondayOf(today), -7 * weeksBefore), [today, weeksBefore]);

  // Group items by date for O(1) lookup per cell.
  const itemsByDate = useMemo(() => {
    const m = new Map<string, PlanGridItem[]>();
    for (const it of items) {
      const list = m.get(it.plannedDate) ?? [];
      list.push(it);
      m.set(it.plannedDate, list);
    }
    return m;
  }, [items]);

  const drawerItems: PlanItemReadonlyRow[] = useMemo(() => {
    if (!selectedDate) return [];
    return (itemsByDate.get(selectedDate) ?? []).map((it) => ({
      id: it.id,
      type: it.type,
      status: it.status,
      planned: it.planned,
      actual: it.actual ?? null,
    }));
  }, [selectedDate, itemsByDate]);

  // Scroll current week into view on mount. Best-effort: jsdom stubs lack scrollIntoView.
  useEffect(() => {
    if (!scrollToCurrentWeek) return;
    const el = currentWeekRef.current;
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
    }
  }, [scrollToCurrentWeek]);

  return (
    <div className="flex flex-col gap-3">
      {Array.from({ length: weeks }, (_, weekIdx) => {
        const monday = addDays(firstMonday, weekIdx * 7);
        const isCurrentWeek = weekIdx === weeksBefore;
        return (
          <div
            key={monday}
            ref={isCurrentWeek ? currentWeekRef : undefined}
            className="flex flex-col gap-1"
          >
            <p className="text-[10px] uppercase tracking-wider text-neutral-500">
              {t('weekHeader')} {monday}
            </p>
            <div className="grid grid-cols-7 gap-1">
              {Array.from({ length: 7 }, (_, dayIdx) => {
                const date = addDays(monday, dayIdx);
                const { d: dom } = parseYmd(date);
                const dayItems = itemsByDate.get(date) ?? [];
                return (
                  <PlanDayCell
                    key={date}
                    date={date}
                    weekday={WD_SHORT[dayIdx]!}
                    dayOfMonth={dom}
                    isToday={date === today}
                    items={dayItems.map((it) => ({ id: it.id, type: it.type, status: it.status }))}
                    onSelect={setSelectedDate}
                  />
                );
              })}
            </div>
          </div>
        );
      })}
      {selectedDate && (
        <PlanDayDrawer
          date={selectedDate}
          items={drawerItems}
          summary={summariesByDate?.[selectedDate]}
          videos={videos}
          onClose={() => setSelectedDate(null)}
        />
      )}
    </div>
  );
}
