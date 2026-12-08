'use client';

import { Square, Timer } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useRestTimer } from './RestTimerProvider';

function mmss(totalSec: number): string {
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function RestTimerButton({
  exerciseKey,
  exerciseName,
  restSec,
}: {
  exerciseKey: string;
  exerciseName: string;
  restSec: number;
}) {
  const t = useTranslations('Today');
  const { active, start, cancel } = useRestTimer();
  const isRunning = active?.exerciseKey === exerciseKey && active.phase === 'running';

  if (isRunning) {
    return (
      <button
        type="button"
        onClick={cancel}
        aria-label={t('restTimerCancel')}
        className="inline-flex items-center gap-1 self-start text-xs tabular-nums text-sky-400"
      >
        <Square className="size-3.5" aria-hidden />
        {mmss(active.remainingSec)}
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => start(exerciseKey, exerciseName, restSec)}
      aria-label={t('restTimerStart')}
      className="inline-flex items-center self-start text-sky-400"
    >
      <Timer className="size-3.5" aria-hidden />
    </button>
  );
}
