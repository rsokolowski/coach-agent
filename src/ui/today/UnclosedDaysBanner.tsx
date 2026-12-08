'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';
import { buttonVariants } from '@/components/ui/button';
import { CloseDayBanner } from './CloseDayBanner';

export function UnclosedDaysBanner({
  count,
  earliestLabel,
  todayHasPlan,
  resumed = false,
}: {
  count: number;
  earliestLabel: string;
  // Whether today already has a plan. Switches the comeback tail copy between "I'll
  // create a plan" (empty day, the usual case) and "I'll adjust today's plan".
  todayHasPlan: boolean;
  // True right after the user switched back to a long-paused goal (the /today?resumed=1
  // redirect). Deep-links to the goal-aware resume opener instead of the generic comeback.
  resumed?: boolean;
}) {
  const t = useTranslations('Today');
  return (
    <CloseDayBanner
      title={resumed ? t('resumeTitle') : t('unclosedTitle')}
      subtitle={
        resumed
          ? t('resumeSubtitle', { count, date: earliestLabel })
          : t('unclosedSubtitle', { count, date: earliestLabel, hasPlan: String(todayHasPlan) })
      }
      action={
        <Link
          href={resumed ? '/chat?reconcile=resume' : '/chat?reconcile=1'}
          className={cn(buttonVariants(), 'shrink-0 bg-amber-500/30 hover:bg-amber-500/40')}
        >
          {resumed ? t('resumeAction') : t('unclosedAction')}
        </Link>
      }
    />
  );
}
