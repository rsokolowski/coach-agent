'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { DaySummaryCard } from '@/ui/common/DaySummaryCard';
import { TodayList } from './TodayList';
import type { ExerciseVideoInfo } from './TodayList';
import type { PlanItemRow } from './PlanItemCard';
import { UpcomingView } from './UpcomingView';
import type { PlanItemReadonlyRow } from '@/ui/plan/PlanItemReadonly';
import { CloseDayCard } from './CloseDayCard';
import { UnclosedDaysBanner } from './UnclosedDaysBanner';
import { RestTimerProvider } from './RestTimerProvider';
import { useCloseDay } from './useCloseDay';
import { useRunningJobs } from '@/ui/jobs/useRunningJobs';
import { useJobDone } from '@/ui/jobs/useJobDone';

// How long the "trainer is processing" toast stays up after a close starts. The job
// itself runs ~30-60s; the chat's "Trener pracuje..." indicator and, when done, the
// day-summary card + proactive message carry it the rest of the way.
const TOAST_MS = 6000;

// Owns the shared close-day state so the combined save+close CTA (inside TodayList)
// and the standalone card drive the same job.
export function TodayClient({
  items,
  videos,
  today,
  daySummary,
  unclosedCount,
  unclosedEarliestLabel,
  todayHasPlan = false,
  resumed = false,
  upcoming = null,
  upcomingVideos,
  upcomingDate,
  showAutosaveHint,
  showCloseDayHint,
}: {
  items: PlanItemRow[];
  videos?: Record<string, ExerciseVideoInfo>;
  today: string;
  daySummary?: string | null;
  unclosedCount?: number;
  unclosedEarliestLabel?: string;
  // Whether today already has plan items; switches the comeback banner's tail copy.
  todayHasPlan?: boolean;
  // Set when the user just switched back to this (paused) goal; routes the unclosed-days
  // banner to the goal-aware resume opener.
  resumed?: boolean;
  // Set when today has no items but a future training day exists — renders a read-only
  // preview instead of the dead-end empty state.
  upcoming?: PlanItemReadonlyRow | null;
  upcomingVideos?: Record<string, ExerciseVideoInfo>;
  upcomingDate?: string;
  // One-time first-run hints, behavior-gated server-side; only reach the loggable
  // TodayList (the Nadchodzące/UpcomingView preview is read-only and gets neither).
  showAutosaveHint?: boolean;
  showCloseDayHint?: boolean;
}) {
  const t = useTranslations('Today');
  const tClose = useTranslations('CloseDay');
  const router = useRouter();
  const closeDay = useCloseDay();
  const { jobs: runningJobs } = useRunningJobs();
  // Scope adoption to THIS day's close: a close_day job for another date (e.g. a late
  // close of yesterday) must not hijack today's card.
  const runningClose =
    runningJobs.find((j) => j.type === 'close_day' && j.date === today) ?? null;
  const hadClose = useRef(false);

  // A stored summary means the trainer already closed this day — read-only mode, no
  // close CTAs, no live loggers.
  const dayClosed = Boolean(daySummary);
  // A close is in flight once we hold its job id (just started / adopted from the
  // combined CTA) or the poll still reports it running. While it runs we hide the close
  // CTA: a transient toast announced it, the chat's "Trener pracuje..." indicator shows
  // ongoing work, and the day-summary card + proactive message land when it finishes.
  const closeInFlight = !dayClosed && (closeDay.jobId !== null || runningClose !== null);

  // A close_day job can outlive this component's state (page reload, other tab): adopt
  // it so the card stays hidden instead of offering a duplicate close.
  useEffect(() => {
    if (runningClose && !closeDay.jobId) closeDay.adopt(runningClose.id);
  }, [runningClose, closeDay]);

  // Precise completion signal: a headless SSE watcher refreshes into the read-only
  // closed view the instant the job ends (a succeeded close stays hidden behind the
  // stored summary; a failed one re-offers "Zamknij dzień" once cleared).
  useJobDone(closeDay.jobId, () => {
    router.refresh();
    closeDay.clear();
  });

  // Backstop for a dropped/aborted SSE: when the running-jobs poll stops reporting the
  // close, refresh + clear too. The `jobId` guard skips this when useJobDone already
  // settled (it nulls jobId), so the normal path refreshes exactly once.
  useEffect(() => {
    if (hadClose.current && !runningClose && closeDay.jobId !== null) {
      router.refresh();
      closeDay.clear();
    }
    hadClose.current = Boolean(runningClose);
  }, [runningClose, router, closeDay]);

  // Transient toast on the rising edge of a close starting (covers both entry points:
  // the standalone card and the combined CTA, plus a reload mid-close).
  const [toastShown, setToastShown] = useState(false);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const prevInFlight = useRef(false);
  useEffect(() => {
    if (closeInFlight && !prevInFlight.current) {
      setToastShown(true);
      clearTimeout(toastTimer.current);
      toastTimer.current = setTimeout(() => setToastShown(false), TOAST_MS);
    }
    prevInFlight.current = closeInFlight;
  }, [closeInFlight]);
  useEffect(() => () => clearTimeout(toastTimer.current), []);

  // One plan item per day. A still-planned item carries the close CTA inside its
  // session logger (logging it closes the day); the standalone card only appears when
  // there's a logged item left to close (its close_day job failed/aborted — the retry
  // path). An empty day (coach planned nothing) has nothing to close and isn't tracked
  // as unclosed, so it gets no card. Neither shows mid-close.
  const plannedItems = items.filter((i) => i.status === 'planned');
  const showCard =
    !dayClosed && !closeInFlight && items.length > 0 && plannedItems.length === 0;
  return (
    <RestTimerProvider>
      {(unclosedCount ?? 0) > 0 && unclosedEarliestLabel && (
        <UnclosedDaysBanner
          count={unclosedCount ?? 0}
          earliestLabel={unclosedEarliestLabel}
          todayHasPlan={todayHasPlan}
          resumed={resumed}
        />
      )}
      {daySummary && <DaySummaryCard title={t('summaryTitle')} content={daySummary} />}
      {items.length === 0 && upcoming ? (
        <UpcomingView
          item={upcoming}
          videos={upcomingVideos}
          date={upcomingDate ?? today}
          today={today}
        />
      ) : (
        <TodayList
          items={items}
          videos={videos}
          closeDay={dayClosed ? undefined : closeDay}
          readOnly={dayClosed}
          showAutosaveHint={showAutosaveHint}
          showCloseDayHint={showCloseDayHint}
        />
      )}
      {showCard && <CloseDayCard today={today} closeDay={closeDay} />}
      {toastShown && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-20 left-1/2 z-30 max-w-xs -translate-x-1/2 rounded-lg border border-amber-500/40 bg-[#221b0a] px-4 py-2 text-center text-sm text-amber-100 shadow-lg"
        >
          {tClose('processing')}
        </div>
      )}
    </RestTimerProvider>
  );
}
