'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { buttonVariants } from '@/components/ui/button';
import { PlanItemCard, type PlanItemRow } from './PlanItemCard';
import { ExerciseChatSheet } from './ExerciseChatSheet';
import type { CloseDayState } from './useCloseDay';
import type { ActualPayload } from '@/server/agent/shapes';

export type ExerciseVideoInfo = {
  id: string;
  url: string;
  videoId: string;
  demoStartSec: number;
};

export function TodayList({
  items,
  videos,
  closeDay,
  readOnly,
  showAutosaveHint,
  showCloseDayHint,
}: {
  items: PlanItemRow[];
  videos?: Record<string, ExerciseVideoInfo>;
  closeDay?: CloseDayState;
  readOnly?: boolean;
  showAutosaveHint?: boolean;
  showCloseDayHint?: boolean;
}) {
  const t = useTranslations('Today');
  const router = useRouter();
  const [chatCtx, setChatCtx] = useState<{ planItemId: string; exerciseName: string } | null>(
    null,
  );

  // Serialize draft saves per item: a newer Zrobione tap supersedes the in-flight
  // PATCH. Aborting prevents stale client reads and narrows — but does not
  // eliminate — server-side reordering (two requests already in flight can still
  // land out of order). At n=1 that residual race is accepted.
  const draftAborts = useRef<Record<string, AbortController>>({});

  const saveDraft = async (planItemId: string, actual: ActualPayload) => {
    draftAborts.current[planItemId]?.abort();
    const controller = new AbortController();
    draftAborts.current[planItemId] = controller;
    try {
      const resp = await fetch('/api/sessions', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan_item_id: planItemId, actual }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        // A draft losing to its own finalization is by-design harmless — the POST
        // already persisted the (more complete) actual, so a 409 here is expected.
        if (resp.status === 409) return;
        // eslint-disable-next-line no-alert
        alert(t('saveError') + ': ' + (await resp.text()));
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return; // superseded by a newer save
      // eslint-disable-next-line no-alert
      alert(t('saveError') + ': ' + (err instanceof Error ? err.message : String(err)));
    }
    // No router.refresh(): a refresh would re-seed nothing (state is client-held)
    // and risks clobbering in-flight typing on slow connections.
  };

  const log = async (planItemId: string, actual: ActualPayload) => {
    // Finalization supersedes any in-flight draft PATCH for this item — abort it so
    // a slow draft can't clobber the just-finalized actual (and its 409 is swallowed).
    draftAborts.current[planItemId]?.abort();
    let resp: Response;
    try {
      resp = await fetch('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan_item_id: planItemId, actual }),
      });
    } catch (err) {
      // eslint-disable-next-line no-alert
      alert(t('saveError') + ': ' + (err instanceof Error ? err.message : String(err)));
      return;
    }
    if (!resp.ok) {
      // eslint-disable-next-line no-alert
      alert(t('saveError') + ': ' + (await resp.text()));
      return;
    }
    // Logging the session finalizes it AND enqueues close_day — adopt the job id so
    // the drawer streams the close run. The session is already saved, so a parse
    // failure here must not skip the refresh below.
    if (closeDay) {
      let jobId: string | null = null;
      try {
        const data = (await resp.json()) as { job_id?: string | null };
        jobId = data.job_id ?? null;
      } catch {
        /* fall through to the missing-job_id alert */
      }
      if (jobId) closeDay.adopt(jobId);
      // eslint-disable-next-line no-alert
      else alert(t('closeStartFailed'));
    }
    router.refresh();
  };

  if (items.length === 0) {
    return (
      <div className="mx-auto max-w-sm rounded-2xl border border-sky-500/20 bg-sky-500/5 p-5 flex flex-col gap-3 text-center">
        <p className="text-sm text-neutral-300">{t('empty')}</p>
        <Link
          href={`/chat?prefill=${encodeURIComponent(t('emptyPrefill'))}`}
          className={buttonVariants({ size: 'lg' })}
        >
          {t('emptyCta')}
        </Link>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {items.map((it) => (
        <PlanItemCard
          key={it.id}
          item={it}
          onLog={log}
          readOnly={readOnly}
          onDraftSave={saveDraft}
          onAskCoach={(planItemId, exerciseName) => setChatCtx({ planItemId, exerciseName })}
          videos={videos}
          showAutosaveHint={showAutosaveHint}
          showCloseDayHint={showCloseDayHint}
        />
      ))}
      {chatCtx && (
        <ExerciseChatSheet
          key={`${chatCtx.planItemId}:${chatCtx.exerciseName}`}
          planItemId={chatCtx.planItemId}
          exerciseName={chatCtx.exerciseName}
          onClose={() => {
            setChatCtx(null);
            // The coach may have updated the plan mid-conversation (update_plan_item);
            // soft refresh re-fetches server components, client state survives.
            router.refresh();
          }}
        />
      )}
    </div>
  );
}
