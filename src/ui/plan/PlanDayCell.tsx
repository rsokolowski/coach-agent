'use client';

import { useTranslations } from 'next-intl';
import { iconForType } from './typeIcons';

export type PlanDayItemSummary = {
  id: string;
  type: string;
  status: string;
};

export function PlanDayCell({
  date,
  weekday,
  dayOfMonth,
  isToday,
  items,
  onSelect,
}: {
  date: string;
  weekday: string;
  dayOfMonth: number;
  isToday: boolean;
  items: PlanDayItemSummary[];
  onSelect: (date: string) => void;
}) {
  const t = useTranslations('Plan');

  const uniqueTypes: string[] = [];
  for (const it of items) {
    if (!uniqueTypes.includes(it.type)) uniqueTypes.push(it.type);
  }

  const ring = isToday ? 'ring-2 ring-amber-400/60' : 'ring-0';

  const itemCountSuffix = items.length === 0
    ? ''
    : items.length === 1 ? ', 1 pozycja' : `, ${items.length} pozycje`;
  const todaySuffix = isToday ? ', dziś' : '';
  const ariaLabel = `${weekday} ${dayOfMonth}${todaySuffix}${itemCountSuffix}`;

  return (
    <button
      type="button"
      aria-label={ariaLabel}
      onClick={() => onSelect(date)}
      className={`flex flex-col items-center justify-start gap-1 rounded-md border border-neutral-800 bg-neutral-900/40 p-1.5 min-h-16 hover:bg-neutral-900/70 ${ring}`}
    >
      <span className="text-[10px] text-neutral-500 uppercase">{weekday}</span>
      <span className="text-sm font-semibold leading-none">{dayOfMonth}</span>
      {isToday && (
        <span className="text-[9px] uppercase tracking-wider text-amber-300">{t('todayPill')}</span>
      )}
      <div className="flex items-center gap-0.5 flex-wrap justify-center">
        {uniqueTypes.map((tType) => {
          const { Icon, colorClass } = iconForType(tType);
          return <Icon key={tType} className={`size-3 ${colorClass}`} aria-hidden />;
        })}
        {items.length > 0 && (
          <span className="text-[9px] text-neutral-400 ml-0.5">{items.length}</span>
        )}
      </div>
    </button>
  );
}
