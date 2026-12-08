'use client';

import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { CloseDayBanner } from './CloseDayBanner';
import type { CloseDayState } from './useCloseDay';

export function CloseDayCard({ today, closeDay }: { today: string; closeDay: CloseDayState }) {
  const t = useTranslations('CloseDay');
  // Deliberately NOT sticky: a pinned card floats over the session logger while
  // scrolling (second-playtest item 2). It sits after the logger instead — the
  // user scrolls to the end of the session and ends up here anyway.
  return (
    <CloseDayBanner
      title={t('cardTitle')}
      subtitle={t('cardSubtitle')}
      action={
        <Button
          type="button"
          onClick={() => void closeDay.start(today)}
          disabled={closeDay.busy}
          className="bg-amber-500/30 hover:bg-amber-500/40"
        >
          {closeDay.busy ? t('starting') : t('start')}
        </Button>
      }
      footer={
        closeDay.error ? (
          <p role="alert" className="text-xs text-rose-300 border border-rose-500/30 bg-rose-500/10 rounded px-2 py-1">
            {closeDay.error}
          </p>
        ) : undefined
      }
    />
  );
}
