'use client';

import { useTranslations } from 'next-intl';

// Full-viewport flash shown when a rest finishes. Fire-and-forget: the provider
// auto-dismisses it after ALARM_VISIBLE_MS; tapping anywhere dismisses early. role=alert so
// it's announced to assistive tech; the pulsing is decorative.
export function RestAlarmOverlay({
  exerciseName,
  onDismiss,
}: {
  exerciseName: string;
  onDismiss: () => void;
}) {
  const t = useTranslations('Today');
  return (
    <div
      role="alert"
      aria-live="assertive"
      onClick={onDismiss}
      className="fixed inset-0 z-50 flex cursor-pointer flex-col items-center justify-center gap-2 bg-sky-500/85 px-6 text-center text-white animate-pulse"
    >
      <p className="text-3xl font-bold">{t('restTimerDone')}</p>
      <p className="text-lg opacity-90">{exerciseName}</p>
    </div>
  );
}
