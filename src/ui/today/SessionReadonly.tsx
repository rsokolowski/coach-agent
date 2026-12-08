'use client';

import { useTranslations } from 'next-intl';
import { formatDuration, formatDistance, formatPace } from '@/lib/format';
import { MOOD_EMOJI } from './MoodPicker';
import type { ActualPayload } from '@/server/agent/shapes';

// Derived, not redeclared: a new ActualSetSchema field shows up here as a type
// error in describeSet instead of silently not rendering.
type ActualSet = ActualPayload['blocks'][number]['exercises'][number]['sets'][number];

function describeSet(s: ActualSet, repsUnit: string): string {
  const parts: string[] = [];
  if (s.reps !== undefined) parts.push(`${s.reps} ${repsUnit}`);
  if (s.weight_kg !== undefined) parts.push(`${s.weight_kg} kg`);
  if (s.rpe !== undefined) parts.push(`RPE ${s.rpe}`);
  if (s.duration_sec !== undefined) parts.push(formatDuration(s.duration_sec));
  if (s.distance_m !== undefined) parts.push(formatDistance(s.distance_m));
  if (s.pace_sec_per_km !== undefined) parts.push(formatPace(s.pace_sec_per_km));
  if (s.notes) parts.push(s.notes);
  return parts.join(' · ');
}

export function SessionReadonly({ actual }: { actual: ActualPayload }) {
  const t = useTranslations('Today');
  return (
    <div className="flex flex-col gap-3">
      {actual.blocks.map((b, bIdx) => (
        <div key={`${b.name}-${bIdx}`} className="flex flex-col gap-1">
          <h3 className="text-xs uppercase tracking-wider text-neutral-400">{b.name}</h3>
          {b.exercises.map((ex, eIdx) => (
            <div key={`${ex.exercise_name}-${eIdx}`} className="flex flex-col gap-0.5">
              <div className="flex items-baseline justify-between gap-2 text-sm">
                <span>{ex.exercise_name}</span>
                {ex.skipped && (
                  <span className="text-xs text-neutral-500">{t('skippedExercise')}</span>
                )}
              </div>
              {!ex.skipped &&
                ex.sets.map((s, sIdx) => {
                  const desc = describeSet(s, t('colReps'));
                  // An all-empty set (user cleared every prefilled metric) would
                  // render a dangling "#N" — skip it.
                  if (!desc) return null;
                  return (
                    <p key={sIdx} className="text-xs text-neutral-400 pl-3">
                      #{sIdx + 1} {desc}
                    </p>
                  );
                })}
              {ex.notes && <p className="text-xs text-neutral-500 italic pl-3">{ex.notes}</p>}
            </div>
          ))}
        </div>
      ))}
      {(actual.felt || actual.duration_min !== undefined) && (
        <div className="flex items-center gap-4 text-xs text-neutral-400">
          {actual.felt && (
            <span>
              {t('feltLabel')}: {MOOD_EMOJI[actual.felt] ?? actual.felt}
            </span>
          )}
          {actual.duration_min !== undefined && (
            <span>
              {t('durationLabel')}: {actual.duration_min} min
            </span>
          )}
        </div>
      )}
      {actual.user_notes && (
        <p className="text-sm text-neutral-300 whitespace-pre-wrap">{actual.user_notes}</p>
      )}
    </div>
  );
}
