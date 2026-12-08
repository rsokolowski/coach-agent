import type { PlannedPayload } from '@/server/agent/shapes';

// Deterministic plan-safety backstop. Static arithmetic, no LLM/DB. Biased to false-negatives:
// fire only on clearly reckless steps, never on normal/aggressive training. Evidence + the
// number rationale: docs/superpowers/specs/2026-06-22-plan-safety-validators-design.md.
export const LOAD_PCT_CAP = 0.33; // > the 2-10% normal / ~15-20% aggressive bands
export const LOAD_FLOOR_KG = 5; // never flag a change at/below this, regardless of % (low-load + plate-pair reality)
export const MAX_TRAINING_DAYS_PER_WEEK = 6; // pragmatic "you left zero rest days" sanity-cap (NOT evidence-based)

// The load-relevant slice of the real ExerciseTargetSchema (shapes.ts): weight_kg is a number,
// the 'BW' (bodyweight) sentinel, a {min,max} range, or absent.
type LoadTarget = { weight_kg?: number | 'BW' | { min: number; max: number } };

// A single comparable kg load, or null when there's nothing numeric to compare (bodyweight,
// range-less, or absent). Ranges use the top (most conservative for catching an upward jump).
export function loadOfTarget(t: LoadTarget): number | null {
  const w = t.weight_kg;
  if (typeof w === 'number') return w;
  if (w && typeof w === 'object' && typeof w.max === 'number') return w.max;
  return null;
}

function loadJumpReckless(prev: number | null, next: number | null): boolean {
  if (prev == null || next == null) return false; // no baseline / non-numeric → not our concern
  if (next <= prev) return false; // de-load always passes
  const allowed = Math.max(LOAD_PCT_CAP * prev, LOAD_FLOOR_KG);
  return next - prev > allowed;
}

export function validatePlanMutation(args: {
  planned: PlannedPayload;
  priorLoadBySlug: Record<string, number>; // most-recent prior numeric load per exercise slug
  trainingDaysInWeek: number; // training (non-rest) days in the 7-day window AFTER this mutation
}): string | null {
  for (const block of args.planned.blocks ?? []) {
    for (const exercise of block.exercises ?? []) {
      const key = exercise.exercise_slug?.trim() || exercise.exercise_name?.trim();
      if (!key) continue;
      const prev = args.priorLoadBySlug[key] ?? null;
      const next = loadOfTarget(exercise.target ?? {});
      if (loadJumpReckless(prev, next)) {
        return `Skok obciążenia w ćwiczeniu „${exercise.exercise_name}" jest zbyt duży (z ${prev} kg na ${next} kg). ` +
          `Zaproponuj mniejszy krok (bezpieczna progresja to ok. 2-10% lub mały przyrost wagi na sesję).`;
      }
    }
  }
  if (args.trainingDaysInWeek > MAX_TRAINING_DAYS_PER_WEEK) {
    return `Plan nie zostawia żadnego dnia odpoczynku w tygodniu (${args.trainingDaysInWeek}/7 dni treningowych). ` +
      `Dodaj co najmniej jeden dzień regeneracji.`;
  }
  return null;
}
