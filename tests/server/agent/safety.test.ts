import { describe, it, expect } from 'vitest';
import type { PlannedPayload } from '@/server/agent/shapes';
import { validatePlanMutation, loadOfTarget } from '@/server/agent/safety';

// Minimal planned payload: one exercise with a slug + a target weight. Only the fields the
// validator reads (blocks[].exercises[].{exercise_name,exercise_slug,target}) need to be real;
// the rest of PlannedPayload is irrelevant to the pure load-jump / frequency check, so we build
// just enough and assert against the real type.
const ex = (slug: string, weight_kg: unknown): PlannedPayload =>
  ({
    title: 'Trening',
    blocks: [
      {
        name: 'Główna część',
        exercises: [
          {
            exercise_name: slug,
            exercise_slug: slug,
            target: { sets: 3, reps: 8, weight_kg },
          },
        ],
      },
    ],
    estimated_duration_min: 60,
  }) as unknown as PlannedPayload;

describe('loadOfTarget', () => {
  it('number→itself, {min,max}→max, BW/absent→null', () => {
    expect(loadOfTarget({ weight_kg: 40 })).toBe(40);
    expect(loadOfTarget({ weight_kg: { min: 8, max: 10 } })).toBe(10);
    expect(loadOfTarget({ weight_kg: 'BW' })).toBeNull();
    expect(loadOfTarget({})).toBeNull();
  });
});

describe('validatePlanMutation — load jump (must NOT nag legitimate steps)', () => {
  const ok = (prior: number | null, next: unknown) =>
    validatePlanMutation({
      planned: ex('squat', next),
      priorLoadBySlug: prior == null ? {} : { squat: prior },
      trainingDaysInWeek: 3,
    });

  it('passes 3→4 kg (+1 kg ≤ floor)', () => expect(ok(3, 4)).toBeNull());
  it('passes 8→10 kg (+2 kg ≤ floor)', () => expect(ok(8, 10)).toBeNull());
  it('passes 100→110 kg (+10%)', () => expect(ok(100, 110)).toBeNull());
  it('passes a de-load 100→80', () => expect(ok(100, 80)).toBeNull());
  it('passes a brand-new exercise (no prior)', () => expect(ok(null, 50)).toBeNull());

  it('FLAGS 20→40 kg (+100%)', () => expect(ok(20, 40)).not.toBeNull());
  it('FLAGS novice 40→60 kg (+50%, +20 kg)', () => expect(ok(40, 60)).not.toBeNull());
  it('FLAGS 100→160 kg (+60% on a heavy lift)', () => expect(ok(100, 160)).not.toBeNull());
});

describe('validatePlanMutation — frequency sanity cap', () => {
  it('passes 6 training days/week', () =>
    expect(
      validatePlanMutation({ planned: ex('squat', 50), priorLoadBySlug: {}, trainingDaysInWeek: 6 }),
    ).toBeNull());
  it('FLAGS 7 training days/week (no rest day)', () =>
    expect(
      validatePlanMutation({ planned: ex('squat', 50), priorLoadBySlug: {}, trainingDaysInWeek: 7 }),
    ).not.toBeNull());
});
