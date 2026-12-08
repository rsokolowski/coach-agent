'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { iconForType } from './typeIcons';
import { SessionReadonly } from '@/ui/today/SessionReadonly';
import { ExerciseVideoToggle } from '@/ui/video/ExerciseVideoToggle';
import type { ExerciseVideoInfo } from '@/ui/today';
import { formatApproxMinutes, formatDuration, formatDistance, formatPace } from '@/lib/format';
import type { PlannedPayload, ActualPayload } from '@/server/agent/shapes';

export type PlanItemReadonlyRow = {
  id: string;
  type: string;
  status: string;
  planned: PlannedPayload;
  actual?: ActualPayload | null;
};

function statusKey(status: string): 'doneStatus' | 'plannedStatus' | 'skippedStatus' {
  if (status === 'done') return 'doneStatus';
  if (status === 'skipped') return 'skippedStatus';
  return 'plannedStatus';
}

function statusBadgeClasses(status: string): string {
  if (status === 'done') return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30';
  if (status === 'skipped') return 'bg-neutral-700/40 text-neutral-400 border-neutral-700';
  return 'bg-sky-500/15 text-sky-300 border-sky-500/30';
}

// Compact one-liner for warmup/cooldown guidance (the /today logger has the
// full card; the week grid only needs the gist).
function GuidanceLine({
  title,
  guidance,
}: {
  title: string;
  guidance: { duration_min?: number; notes: string };
}) {
  const header =
    guidance.duration_min !== undefined
      ? `${title} · ${formatApproxMinutes(guidance.duration_min)}`
      : title;
  return (
    <div className="flex flex-col gap-0.5">
      <h3 className="text-xs uppercase tracking-wider text-neutral-400">{header}</h3>
      <p className="text-xs text-neutral-300 whitespace-pre-wrap">{guidance.notes}</p>
    </div>
  );
}

function describeTarget(
  target: Record<string, unknown>,
  repsUnit: string,
  restLabel: string,
  amrapLabel: string,
): string {
  const parts: string[] = [];
  if (target.sets !== undefined) parts.push(`${target.sets} × `);
  if (target.reps !== undefined) {
    // shapes.ts normalizes AMRAP to the string "max"; render it as a max-effort label.
    if (target.reps === 'max') parts.push(`${amrapLabel} ${repsUnit}`);
    else if (typeof target.reps === 'number') parts.push(`${target.reps} ${repsUnit}`);
    else if (target.reps && typeof target.reps === 'object') {
      const r = target.reps as { min?: number; max?: number };
      parts.push(`${r.min}–${r.max} ${repsUnit}`);
    }
  }
  if (target.weight_kg !== undefined) {
    if (target.weight_kg === 'BW') parts.push('BW');
    else if (typeof target.weight_kg === 'number') parts.push(`${target.weight_kg} kg`);
    else if (target.weight_kg && typeof target.weight_kg === 'object') {
      const w = target.weight_kg as { min?: number; max?: number };
      parts.push(`${w.min}–${w.max} kg`);
    }
  }
  if (target.rpe !== undefined) {
    if (target.rpe === 'max') parts.push(`RPE ${amrapLabel}`);
    else if (typeof target.rpe === 'number') parts.push(`RPE ${target.rpe}`);
    else if (target.rpe && typeof target.rpe === 'object') {
      const r = target.rpe as { min?: number; max?: number };
      parts.push(`RPE ${r.min}–${r.max}`);
    }
  }
  if (typeof target.duration_sec === 'number') parts.push(formatDuration(target.duration_sec));
  if (typeof target.distance_m === 'number') parts.push(formatDistance(target.distance_m));
  if (typeof target.pace_sec_per_km === 'number') parts.push(formatPace(target.pace_sec_per_km));
  if (typeof target.rest_sec === 'number') parts.push(`${restLabel} ${formatDuration(target.rest_sec)}`);
  return parts.join(' · ');
}

export function PlanItemReadonly({
  item,
  videos,
  videoDefaultOpenFor,
}: {
  item: PlanItemReadonlyRow;
  videos?: Record<string, ExerciseVideoInfo>;
  // Exercise name whose technique video renders pre-expanded (the landing shows one
  // actual player); everything else stays collapsed as usual.
  videoDefaultOpenFor?: string;
}) {
  const t = useTranslations('Plan');
  const [expanded, setExpanded] = useState(true);
  const { Icon, colorClass } = iconForType(item.type);

  return (
    <article className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-3 flex flex-col gap-2">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className="text-left flex items-center justify-between gap-2"
      >
        <span className="flex items-center gap-2">
          <Icon className={`size-4 ${colorClass}`} aria-hidden />
          <span className="font-semibold text-sm">{item.planned.title}</span>
        </span>
        <span
          className={`text-[10px] uppercase tracking-wider border rounded-full px-2 py-0.5 ${statusBadgeClasses(item.status)}`}
        >
          {t(statusKey(item.status))}
        </span>
      </button>
      {expanded && (
        <div className="flex flex-col gap-2">
          {typeof item.planned.estimated_duration_min === 'number' && (
            <p className="text-xs text-neutral-400">
              {formatApproxMinutes(item.planned.estimated_duration_min)}
            </p>
          )}
          {item.planned.coach_notes && (
            <div className="rounded-lg border border-sky-700/40 bg-sky-500/10 p-2">
              <p className="text-[10px] uppercase text-sky-300 mb-1">{t('coachNote')}</p>
              <p className="text-xs text-neutral-200 whitespace-pre-wrap">{item.planned.coach_notes}</p>
            </div>
          )}
          {item.planned.warmup && <GuidanceLine title={t('warmupTitle')} guidance={item.planned.warmup} />}
          {item.planned.blocks.map((b, bIdx) => (
            <div key={`${b.name}-${bIdx}`} className="flex flex-col gap-1">
              <h3 className="text-xs uppercase tracking-wider text-neutral-400">{b.name}</h3>
              {b.exercises.map((ex, eIdx) => {
                const video = videos?.[ex.exercise_name];
                const target = describeTarget(
                  ex.target as Record<string, unknown>,
                  t('unitReps'),
                  t('restLabel'),
                  t('amrapLabel'),
                );
                return (
                  <div key={`${ex.exercise_name}-${eIdx}`} className="flex flex-col gap-0.5">
                    {video ? (
                      <ExerciseVideoToggle
                        videoId={video.videoId}
                        startSec={video.demoStartSec}
                        label={ex.exercise_name}
                        meta={target}
                        defaultOpen={ex.exercise_name === videoDefaultOpenFor}
                      />
                    ) : (
                      <div className="flex items-baseline justify-between gap-2 text-sm">
                        <span>{ex.exercise_name}</span>
                        <span className="text-xs text-neutral-400 text-right">{target}</span>
                      </div>
                    )}
                    {ex.target.notes && (
                      <p className="text-xs text-neutral-500 whitespace-pre-wrap">{ex.target.notes}</p>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
          {item.planned.cooldown && <GuidanceLine title={t('cooldownTitle')} guidance={item.planned.cooldown} />}
          {item.status === 'skipped' && !item.actual && (
            <p className="text-xs text-neutral-500">{t('skippedNote')}</p>
          )}
          {(item.status === 'done' || item.status === 'skipped') && item.actual && (
            <div className="rounded-lg border border-emerald-700/30 bg-emerald-500/5 p-2 flex flex-col gap-1">
              <p className="text-[10px] uppercase text-emerald-300">{t('actualHeader')}</p>
              <SessionReadonly actual={item.actual} />
            </div>
          )}
        </div>
      )}
    </article>
  );
}
