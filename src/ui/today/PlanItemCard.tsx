'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { SessionLogger } from './SessionLogger';
import { SessionReadonly } from './SessionReadonly';
import type { ExerciseVideoInfo } from './TodayList';
import type { PlannedPayload, ActualPayload } from '@/server/agent/shapes';

export type PlanItemRow = {
  id: string;
  type: string;
  status: string;
  planned: PlannedPayload;
  actual?: ActualPayload | null;
};

export function PlanItemCard({
  item,
  onLog,
  readOnly,
  onDraftSave,
  onAskCoach,
  videos,
  showAutosaveHint,
  showCloseDayHint,
}: {
  item: PlanItemRow;
  onLog: (planItemId: string, actual: ActualPayload) => Promise<void>;
  // A closed day is fully read-only: a still-planned item (agent forgot to
  // reconcile) shows "no data" instead of a live logger.
  readOnly?: boolean;
  onDraftSave: (planItemId: string, actual: ActualPayload) => void;
  onAskCoach?: (planItemId: string, exerciseName: string) => void;
  videos?: Record<string, ExerciseVideoInfo>;
  showAutosaveHint?: boolean;
  showCloseDayHint?: boolean;
}) {
  const t = useTranslations('Today');
  const [expanded, setExpanded] = useState(item.status === 'planned');
  const [busy, setBusy] = useState(false);
  const isDone = item.status === 'done';
  const isSkipped = item.status === 'skipped';
  // Localize the corner type badge for every plan type (not just rest) so it never mixes Polish
  // with the raw English enum; fall back to the raw type for anything unmapped (e.g. close_day).
  const typeLabels: Record<string, string> = {
    work: t('typeWork'),
    mobility: t('typeMobility'),
    cardio: t('typeCardio'),
    custom: t('typeCustom'),
    rest: t('typeRest'),
  };
  const typeLabel = typeLabels[item.type] ?? item.type;
  // A rest day (and any blockless item) has nothing to log. Rendering the SessionLogger for it
  // would autosave an empty `{ blocks: [] }` payload, which ActualPayloadSchema rejects with
  // blocks.min(1) → a "Błąd zapisu" alert. Show a rest note instead. Planned rest/close_day
  // items legitimately carry zero blocks (shapes.ts); `?.` guards a malformed planned payload.
  const hasBlocks = (item.planned.blocks?.length ?? 0) > 0;

  const handleSubmit = async (actual: ActualPayload) => {
    if (busy) return;
    setBusy(true);
    try {
      await onLog(item.id, actual);
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-3 flex flex-col gap-2">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="text-left flex items-center justify-between gap-2"
      >
        <span className="font-semibold text-sm">{item.planned.title}</span>
        <span className="text-xs text-neutral-500">
          {isDone ? '✓' : isSkipped ? '—' : typeLabel}
        </span>
      </button>
      {expanded && !isDone && !isSkipped && readOnly && (
        <p className="text-sm text-neutral-400">{t('noActual')}</p>
      )}
      {expanded && !isDone && !isSkipped && !readOnly && (
        hasBlocks ? (
          <SessionLogger
            planItemId={item.id}
            planned={item.planned}
            draft={item.actual}
            onSubmit={handleSubmit}
            onDraftSave={(actual) => onDraftSave(item.id, actual)}
            busy={busy}
            onAskCoach={onAskCoach ? (name) => onAskCoach(item.id, name) : undefined}
            videos={videos}
            showAutosaveHint={showAutosaveHint}
            showCloseDayHint={showCloseDayHint}
          />
        ) : (
          <p className="text-sm text-neutral-400">{t('restDay')}</p>
        )
      )}
      {expanded && isDone && (
        item.actual ? (
          <SessionReadonly actual={item.actual} />
        ) : (
          <p className="text-sm text-neutral-400">{t('noActual')}</p>
        )
      )}
      {expanded && isSkipped && (
        <p className="text-sm text-neutral-500">{t('skippedSession')}</p>
      )}
    </article>
  );
}
