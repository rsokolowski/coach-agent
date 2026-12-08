import { describe, it, expect } from 'vitest';
import {
  UserProfileSchema,
  UserProfilePatchSchema,
  GoalProfileSchema,
  GoalProfilePatchSchema,
  PlannedPayloadSchema,
  PlannedExerciseSchema,
  ActualPayloadSchema,
  ChartSpecSchema,
} from '@/server/agent/shapes';

describe('UserProfileSchema', () => {
  it('accepts a fully populated profile', () => {
    const r = UserProfileSchema.parse({
      basics: { age: 32, sex: 'male', weight_kg: 75, height_cm: 178 },
      notes: '## Kontekst treningowy\n\n…',
    });
    expect(r.basics?.weight_kg).toBe(75);
  });

  it('accepts an empty profile', () => {
    expect(UserProfileSchema.parse({})).toEqual({ notes: '' });
  });

  it('rejects sex other than male/female', () => {
    expect(() =>
      UserProfileSchema.parse({ basics: { sex: 'other' } }),
    ).toThrow();
  });
});

describe('UserProfilePatchSchema', () => {
  it('accepts a deep patch with only some fields', () => {
    const r = UserProfilePatchSchema.parse({ basics: { weight_kg: 76 } });
    expect(r.basics?.weight_kg).toBe(76);
  });

  it('rejects unknown top-level keys', () => {
    expect(() => UserProfilePatchSchema.parse({ unknown: 'x' })).toThrow();
  });

  // F7: the model sends `null` for unknown age/sex rather than omitting — accept it (null =
  // "unknown"). The basics fields are .nullable(); the tool's merge later drops null fields.
  it('accepts null age/sex (treated as "unknown")', () => {
    const r = UserProfilePatchSchema.parse({ basics: { age: null, sex: null, weight_kg: 80 } });
    expect(r.basics?.age).toBeNull();
    expect(r.basics?.sex).toBeNull();
    expect(r.basics?.weight_kg).toBe(80);
  });

  it('accepts null weight/height too', () => {
    const r = UserProfilePatchSchema.parse({ basics: { weight_kg: null, height_cm: null } });
    expect(r.basics?.weight_kg).toBeNull();
    expect(r.basics?.height_cm).toBeNull();
  });

  // F6: the model occasionally wraps the patch in a stray `{patch:…}` / `{value:…}` envelope.
  // unwrapPatch peels a single such wrapper before validation so it doesn't hard-fail.
  it('unwraps a stray {patch:{…}} envelope', () => {
    const r = UserProfilePatchSchema.parse({ patch: { basics: { weight_kg: 77 } } });
    expect(r.basics?.weight_kg).toBe(77);
  });

  it('unwraps a stray {value:{…}} envelope', () => {
    const r = UserProfilePatchSchema.parse({ value: { notes: 'siła' } });
    expect(r.notes).toBe('siła');
  });
});

describe('GoalProfileSchema', () => {
  it('accepts a goal with target', () => {
    const r = GoalProfileSchema.parse({
      statement: 'Podciągnięcie na jednej ręce',
      target: { metric: 'one_arm_pullup_reps', value: 1, deadline: '2027-02-21' },
    });
    expect(r.target?.metric).toBe('one_arm_pullup_reps');
  });

  it('GoalProfilePatchSchema allows partial', () => {
    const r = GoalProfilePatchSchema.parse({ statement: 'New statement' });
    expect(r.statement).toBe('New statement');
  });

  // F6: a stray {patch:{…}} wrapper on update_goal_profile is unwrapped, not rejected.
  it('GoalProfilePatchSchema unwraps a stray {patch:{…}} wrapper', () => {
    const r = GoalProfilePatchSchema.parse({ patch: { statement: 'Wrapped statement' } });
    expect(r.statement).toBe('Wrapped statement');
  });

  it('GoalProfilePatchSchema unwraps a stray {value:{…}} wrapper', () => {
    const r = GoalProfilePatchSchema.parse({ value: { outcome: 'Dwa podciągnięcia' } });
    expect(r.outcome).toBe('Dwa podciągnięcia');
  });
});

describe('PlannedPayloadSchema', () => {
  it('accepts a valid plan item planned payload', () => {
    const r = PlannedPayloadSchema.parse({
      title: 'Heavy Pull',
      blocks: [
        {
          name: 'Główna praca',
          exercises: [
            {
              exercise_name: 'podciąganie z obciążeniem',
              target: { sets: 5, reps: { min: 3, max: 5 }, weight_kg: 'BW', rest_sec: 180 },
            },
          ],
        },
      ],
      estimated_duration_min: 60,
    });
    expect(r.blocks[0]?.exercises[0]?.exercise_name).toBe('podciąganie z obciążeniem');
  });

  // Real-LLM evals show models intermittently send numeric fields as strings; the
  // validator coerces them gracefully rather than forcing a retry. Range branches
  // (reps/weight min/max) and 'BW' must keep working through the coercion.
  it('coerces numeric-string fields (target + range branches + estimated_duration_min)', () => {
    const r = PlannedPayloadSchema.parse({
      title: 'Heavy Pull',
      blocks: [
        {
          name: 'Główna praca',
          exercises: [
            {
              exercise_name: 'podciąganie',
              target: { sets: '5', reps: { min: '3', max: '5' }, weight_kg: 'BW', rest_sec: '180' },
            },
          ],
        },
      ],
      estimated_duration_min: '60',
    });
    const target = r.blocks[0]!.exercises[0]!.target;
    expect(target.sets).toBe(5);
    expect(target.reps).toEqual({ min: 3, max: 5 });
    expect(target.weight_kg).toBe('BW');
    expect(target.rest_sec).toBe(180);
    expect(r.estimated_duration_min).toBe(60);
  });

  // Edge: empty string is NOT silently coerced to 0 (bare z.coerce.number() would).
  // It stays a string so z.number() rejects it — same as any non-numeric garbage.
  it('rejects empty-string and non-numeric-string numeric fields', () => {
    const make = (sets: unknown) => ({
      title: 'X',
      blocks: [{ name: 'A', exercises: [{ exercise_name: 'p', target: { sets } }] }],
      estimated_duration_min: 60,
    });
    expect(() => PlannedPayloadSchema.parse(make(''))).toThrow();
    expect(() => PlannedPayloadSchema.parse(make('abc'))).toThrow();
  });

  it('accepts optional warmup and cooldown guidance', () => {
    const r = PlannedPayloadSchema.parse({
      title: 'Trening C',
      blocks: [
        { name: 'Główna', exercises: [{ exercise_name: 'podciąganie', target: { sets: 3, reps: 8 } }] },
      ],
      estimated_duration_min: 45,
      warmup: { duration_min: 10, notes: 'Nadgarstki, łokcie, barki.\nKrążenia ramion.' },
      cooldown: { notes: 'Rozciąganie przedramion, wiszenie bierne.' },
    });
    expect(r.warmup?.duration_min).toBe(10);
    expect(r.cooldown?.duration_min).toBeUndefined();
    expect(r.cooldown?.notes).toMatch(/wiszenie/);
  });

  it('rejects warmup without notes', () => {
    expect(() =>
      PlannedPayloadSchema.parse({
        title: 'X',
        blocks: [{ name: 'A', exercises: [{ exercise_name: 'e', target: {} }] }],
        estimated_duration_min: 30,
        warmup: { duration_min: 10 },
      }),
    ).toThrow();
  });

  it('rejects unknown keys inside cooldown', () => {
    expect(() =>
      PlannedPayloadSchema.parse({
        title: 'X',
        blocks: [{ name: 'A', exercises: [{ exercise_name: 'e', target: {} }] }],
        estimated_duration_min: 30,
        cooldown: { notes: 'ok', exercises: [] },
      }),
    ).toThrow();
  });

  // A rest day legitimately has no exercise blocks. The schema must NOT reject an
  // empty `blocks` array — the type-conditional rule (training days need >=1 block)
  // lives on the add_plan_item input, where `type` is available. Here, at the payload
  // level, an empty blocks array is allowed.
  it('accepts a planned payload with empty blocks (rest day has no exercises)', () => {
    const r = PlannedPayloadSchema.parse({
      title: 'Dzień wolny',
      blocks: [],
      estimated_duration_min: 0,
    });
    expect(r.blocks).toEqual([]);
  });

  // A block that IS present still needs >=1 exercise — only the universal >=1-block
  // rule was dropped, not the per-block exercise rule.
  it('still rejects a present block with zero exercises', () => {
    expect(() =>
      PlannedPayloadSchema.parse({
        title: 'X',
        blocks: [{ name: 'Pusty blok', exercises: [] }],
        estimated_duration_min: 30,
      }),
    ).toThrow();
  });

  it('accepts an optional exercise_slug on planned exercises', () => {
    const ex = { exercise_name: 'podciąganie', exercise_slug: 'pull-up', target: { sets: 3, reps: 5 } };
    expect(PlannedExerciseSchema.parse(ex).exercise_slug).toBe('pull-up');
    expect(PlannedExerciseSchema.parse({ exercise_name: 'podciąganie', target: { sets: 3 } }).exercise_slug)
      .toBeUndefined();
  });
});

// Real-LLM evals (esp. DeepSeek) show models routinely send HUMAN rep-schemes into the
// numeric reps/rpe fields: "6-8", "8-10", "max"/"maks"/"AMRAP", {amrap:true}. These used
// to be rejected (invalid_union), forcing a retry and a red "Błąd" chip. The schema now
// accepts the common forms: dash ranges -> {min,max}; max/amrap forms -> the string "max"
// sentinel (the one representation /plan's describeTarget renders without garbage — an
// object sentinel would print "undefined–undefined"). Tested via the reps field of
// PlannedPayloadSchema, which is the NumberOrRangeSchema this targets.
describe('reps/rpe range + AMRAP coercion (NumberOrRangeSchema)', () => {
  const repsOf = (reps: unknown) =>
    PlannedPayloadSchema.parse({
      title: 'X',
      blocks: [{ name: 'A', exercises: [{ exercise_name: 'p', target: { reps } }] }],
      estimated_duration_min: 30,
    }).blocks[0]!.exercises[0]!.target.reps;
  const rpeOf = (rpe: unknown) =>
    PlannedPayloadSchema.parse({
      title: 'X',
      blocks: [{ name: 'A', exercises: [{ exercise_name: 'p', target: { rpe } }] }],
      estimated_duration_min: 30,
    }).blocks[0]!.exercises[0]!.target.rpe;

  it('parses a hyphen range "6-8" -> {min,max}', () => {
    expect(repsOf('6-8')).toEqual({ min: 6, max: 8 });
    expect(repsOf('8-10')).toEqual({ min: 8, max: 10 });
  });

  it('parses an en-dash / em-dash / spaced range', () => {
    expect(repsOf('8–10')).toEqual({ min: 8, max: 10 }); // en dash
    expect(repsOf('8—10')).toEqual({ min: 8, max: 10 }); // em dash
    expect(repsOf('6 - 8')).toEqual({ min: 6, max: 8 });
    expect(rpeOf('6-7')).toEqual({ min: 6, max: 7 });
  });

  it('parses decimal range bounds (e.g. RPE 7.5-8.5)', () => {
    expect(rpeOf('7.5-8.5')).toEqual({ min: 7.5, max: 8.5 });
  });

  // A reversed range ("8-6") must normalize to min<=max rather than being stored as
  // {min:8,max:6} (which renders backwards and breaks any min<=max assumption downstream).
  it('normalizes a reversed range so min<=max (swaps the bounds)', () => {
    expect(repsOf('8-6')).toEqual({ min: 6, max: 8 });
    expect(rpeOf('8.5-7.5')).toEqual({ min: 7.5, max: 8.5 });
  });

  it('maps max/maks/AMRAP (string + {amrap:true}) to the "max" sentinel', () => {
    expect(repsOf('max')).toBe('max');
    expect(repsOf('maks')).toBe('max');
    expect(repsOf('maksymalnie')).toBe('max');
    expect(repsOf('AMRAP')).toBe('max');
    expect(repsOf('amrap')).toBe('max');
    expect(repsOf('do upadku')).toBe('max');
    expect(repsOf({ amrap: true })).toBe('max');
    expect(repsOf({ max: true })).toBe('max');
  });

  it('keeps coercing clean numeric strings to numbers (regression guard)', () => {
    expect(repsOf('8')).toBe(8);
    expect(repsOf('8.5')).toBe(8.5);
    expect(repsOf(8)).toBe(8);
    expect(repsOf({ min: '3', max: '5' })).toEqual({ min: 3, max: 5 });
  });

  it('still rejects genuinely semantic prose (left for fix A to surface)', () => {
    const make = (reps: unknown) => ({
      title: 'X',
      blocks: [{ name: 'A', exercises: [{ exercise_name: 'p', target: { reps } }] }],
      estimated_duration_min: 30,
    });
    expect(() => PlannedPayloadSchema.parse(make('8 na stronę'))).toThrow();
    expect(() => PlannedPayloadSchema.parse(make('60-70% AMRAP'))).toThrow();
    expect(() => PlannedPayloadSchema.parse(make('8/s'))).toThrow();
  });
});

// F4: the model frequently wraps a SCALAR numeric target field in an object —
// duration_sec: {value:30}, pace_sec_per_km: {seconds:360}, rest_sec: {min,max}, etc.
// A bare z.number() rejected these ("target.duration_sec: expected number, received object"),
// wasting a retry on nearly every onboarding. coerceScalarNumber now normalizes the common
// wrapper shapes to a scalar BEFORE validation; genuinely un-coercible objects still reject.
describe('add_plan_item target scalar-object coercion (F4)', () => {
  const targetOf = (target: Record<string, unknown>) =>
    PlannedPayloadSchema.parse({
      title: 'X',
      blocks: [{ name: 'A', exercises: [{ exercise_name: 'p', target }] }],
      estimated_duration_min: 30,
    }).blocks[0]!.exercises[0]!.target;

  it('coerces {value:30} to 30 (duration_sec)', () => {
    expect(targetOf({ duration_sec: { value: 30 } }).duration_sec).toBe(30);
  });

  it('coerces {seconds:…} / {sec:…} object shapes', () => {
    expect(targetOf({ duration_sec: { seconds: 45 } }).duration_sec).toBe(45);
    expect(targetOf({ rest_sec: { sec: 90 } }).rest_sec).toBe(90);
  });

  it('coerces pace_sec_per_km wrapped as {value}', () => {
    expect(targetOf({ pace_sec_per_km: { value: 360 } }).pace_sec_per_km).toBe(360);
  });

  it('coerces a {min,max} range on a scalar field to the midpoint', () => {
    expect(targetOf({ rest_sec: { min: 60, max: 120 } }).rest_sec).toBe(90);
  });

  // C3: the generic "exactly one numeric field -> use it" catch-all was REMOVED — it could
  // lift a value out of the WRONG unit (duration_sec:{minutes:5} -> 5, silently 5s not 5min).
  // Only the whitelisted wrapper keys + {min,max} are lifted; a non-whitelisted single-field
  // wrapper now falls through and is REJECTED so the model retries with a clean scalar.
  it('rejects a non-whitelisted single-numeric-field wrapper (no wrong-unit lift)', () => {
    expect(() => targetOf({ duration_sec: { minutes: 5 } })).toThrow();
    expect(() => targetOf({ duration_sec: { duration: 20 } })).toThrow();
    expect(() => targetOf({ distance_m: { km: 1 } })).toThrow();
  });

  it('coerces a numeric STRING inside the wrapper ({value:"30"} -> 30)', () => {
    expect(targetOf({ duration_sec: { value: '30' } }).duration_sec).toBe(30);
  });

  it('coerces sets wrapped as {value}', () => {
    expect(targetOf({ sets: { value: 5 } }).sets).toBe(5);
  });

  it('leaves a bare scalar (number / numeric string) untouched', () => {
    expect(targetOf({ duration_sec: 30 }).duration_sec).toBe(30);
    expect(targetOf({ duration_sec: '30' }).duration_sec).toBe(30);
  });

  it('still rejects a genuinely un-coercible object (empty / multi-numeric-field)', () => {
    expect(() => targetOf({ duration_sec: {} })).toThrow();
    expect(() => targetOf({ duration_sec: { a: 1, b: 2 } })).toThrow();
  });

  // The other model-authored scalar durations in add_plan_item (siblings of target) get the same
  // tolerance, so one object-wrapped duration doesn't fail the whole call.
  it('coerces object-wrapped estimated_duration_min and warmup/cooldown duration_min', () => {
    const r = PlannedPayloadSchema.parse({
      title: 'X',
      blocks: [{ name: 'A', exercises: [{ exercise_name: 'p', target: { sets: 3 } }] }],
      estimated_duration_min: { value: 45 },
      warmup: { duration_min: { seconds: 10 }, notes: 'rozgrzewka' },
    });
    expect(r.estimated_duration_min).toBe(45);
    expect(r.warmup?.duration_min).toBe(10);
  });
});

describe('ActualPayloadSchema', () => {
  it('accepts a logged session', () => {
    const r = ActualPayloadSchema.parse({
      blocks: [
        {
          name: 'Główna praca',
          exercises: [{ exercise_name: 'podciąganie', sets: [{ reps: 5, weight_kg: 20, rpe: 8 }] }],
        },
      ],
      felt: 'good',
      duration_min: 55,
    });
    expect(r.felt).toBe('good');
  });
});

describe('ChartSpecSchema', () => {
  it('accepts a valid line-chart spec with metric enum', () => {
    const r = ChartSpecSchema.parse({
      type: 'line',
      title: 'Top set podciągnięć z obciążeniem',
      source: {
        from: 'plan_items_done',
        filter: { exercise_name: 'podciąganie z obciążeniem' },
        metric: 'top_set_weight',
        bucket: 'session',
        smoothing: 'none',
      },
    });
    expect(r.source.metric).toBe('top_set_weight');
  });

  it('accepts custom_jsonpath metric', () => {
    const r = ChartSpecSchema.parse({
      type: 'bar',
      title: 'X',
      source: {
        from: 'plan_items_done',
        metric: { custom_jsonpath: '$.felt', agg: 'last' },
        bucket: 'day',
      },
    });
    expect(typeof r.source.metric === 'object' && r.source.metric.agg).toBe('last');
  });

  it('rejects chart with from other than plan_items_done', () => {
    expect(() =>
      ChartSpecSchema.parse({ type: 'line', title: 'x', source: { from: 'unknown', metric: 'session_count', bucket: 'day' } }),
    ).toThrow();
  });

  // F6: an unsupported/stray key (e.g. a `smoothing` value outside the enum, or an extra flag)
  // no longer hard-fails the whole chart — passthrough ignores unknowns. Known fields still validate.
  it('tolerates a stray key on the source instead of rejecting (F6)', () => {
    const r = ChartSpecSchema.parse({
      type: 'line',
      title: 'X',
      source: {
        from: 'plan_items_done',
        metric: 'session_count',
        bucket: 'week',
        smoothing: 'none',
        rolling_window: 7, // unsupported extra key — must be tolerated, not rejected
      },
    });
    expect(r.source.metric).toBe('session_count');
  });

  it('tolerates a stray key at the top level and inside filter (F6)', () => {
    const r = ChartSpecSchema.parse({
      type: 'bar',
      title: 'X',
      theme: 'dark', // stray top-level key
      source: {
        from: 'plan_items_done',
        metric: 'session_count',
        bucket: 'day',
        filter: { exercise_name: 'podciąganie', highlight: true }, // stray filter key
      },
    });
    expect(r.source.filter?.exercise_name).toBe('podciąganie');
  });

  // A2: smoothing is a KNOWN key, so .passthrough() does NOT relax its enum — an out-of-enum
  // value would reject the whole chart_define. .catch('none') makes it fall back to a safe
  // default instead of failing (coerce, don't reject). Absent smoothing stays absent.
  it('falls back an out-of-enum smoothing to "none" instead of rejecting (A2)', () => {
    const r = ChartSpecSchema.parse({
      type: 'line',
      title: 'X',
      source: {
        from: 'plan_items_done',
        metric: 'session_count',
        bucket: 'week',
        smoothing: 'ema30', // not in the enum — coerced to 'none', not rejected
      },
    });
    expect(r.source.smoothing).toBe('none');
  });

  it('keeps a valid smoothing value and leaves an absent one absent', () => {
    const valid = ChartSpecSchema.parse({
      type: 'line', title: 'X',
      source: { from: 'plan_items_done', metric: 'session_count', bucket: 'week', smoothing: 'ema7' },
    });
    expect(valid.source.smoothing).toBe('ema7');
    const absent = ChartSpecSchema.parse({
      type: 'line', title: 'X',
      source: { from: 'plan_items_done', metric: 'session_count', bucket: 'week' },
    });
    expect(absent.source.smoothing).toBeUndefined();
  });
});
