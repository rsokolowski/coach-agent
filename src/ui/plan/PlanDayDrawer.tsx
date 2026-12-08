'use client';

import { useTranslations } from 'next-intl';
import { Modal } from '@/ui/common/Modal';
import { DaySummaryCard } from '@/ui/common/DaySummaryCard';
import { PlanItemReadonly, type PlanItemReadonlyRow } from './PlanItemReadonly';
import type { ExerciseVideoInfo } from '@/ui/today';

export function PlanDayDrawer({
  date,
  items,
  summary,
  videos,
  onClose,
}: {
  date: string;
  items: PlanItemReadonlyRow[];
  summary?: string;
  videos?: Record<string, ExerciseVideoInfo>;
  onClose: () => void;
}) {
  const t = useTranslations('Plan');
  return (
    <Modal ariaLabel={t('dayDetail')} headerTitle={date} closeLabel={t('close')} onClose={onClose}>
      <div className="flex flex-col gap-2">
        {summary && <DaySummaryCard title={t('daySummaryTitle')} content={summary} size="sm" />}
        {items.length === 0 ? (
          <p className="text-sm text-neutral-500">{t('noItems')}</p>
        ) : (
          items.map((it) => <PlanItemReadonly key={it.id} item={it} videos={videos} />)
        )}
      </div>
    </Modal>
  );
}
