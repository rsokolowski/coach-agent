import { z } from 'zod';

// Real-LLM evals show models intermittently send numeric tool fields as JSON strings
// (e.g. add_plan_item target sets:"3", reps:"5", rest_sec:"120"). A bare z.number()
// rejects those, forcing the model to retry. coerceNumber() wraps a (possibly
// constrained) number schema with a preprocessor that coerces numeric strings to numbers
// as a graceful safety net while still rejecting non-numeric garbage:
// - "3" -> 3, "120.5" -> 120.5, 7 -> 7 (unchanged)
// - "" / "   " stay strings (the inner schema rejects them; we do NOT silently map to 0,
//   which is what bare z.coerce.number() would do)
// - "abc" -> NaN -> rejected
// Pass the fully-constrained number schema in (e.g. coerceNumber(z.number().int().min(1)))
// so .int()/.min()/.max()/.positive() still apply; chain .optional()/.default() outside.
export function coerceNumber<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess((v) => {
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if (trimmed === '') return v; // let the inner schema reject it instead of coercing to 0
      const n = Number(trimmed);
      return Number.isNaN(n) ? v : n; // non-numeric strings stay strings -> rejected
    }
    return v;
  }, schema);
}

// Models also wrap a SCALAR numeric field in an OBJECT — duration_sec:{value:30},
// pace_sec_per_km:{seconds:360}, rest_sec:{min,max} — which a bare z.number() rejects.
// extractScalarNumber unwraps the common shapes before coerceNumber runs (so a numeric-string
// inside the wrapper still coerces). The named-key list is deliberately conservative: only
// wrapper labels we've actually seen, to avoid lifting a number out of an object the model meant
// to keep structured. Un-coercible objects fall through unchanged so the inner schema still
// rejects with the original error.
const SCALAR_KEYS = ['value', 'seconds', 'sec', 'secs', 'number'] as const;
function isNumericish(v: unknown): boolean {
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v === 'string') {
    const t = v.trim();
    return t !== '' && !Number.isNaN(Number(t));
  }
  return false;
}
function extractScalarNumber(v: unknown): unknown {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
  const o = v as Record<string, unknown>;
  for (const k of SCALAR_KEYS) {
    if (k in o && isNumericish(o[k])) return o[k];
  }
  // {min,max} -> midpoint. INTENTIONALLY distinct from NumberOrRangeSchema/normalizeRepScheme,
  // which PRESERVE a range for reps/rpe: these are true scalars that can't hold a range, so the
  // centre is the only sensible single value. Don't "unify" the two paths.
  if (isNumericish(o.min) && isNumericish(o.max)) {
    return (Number(o.min) + Number(o.max)) / 2;
  }
  // Only the whitelisted wrapper keys (above) and {min,max} are lifted. A generic
  // "exactly one numeric field -> use it" catch-all is DELIBERATELY absent: it can lift a
  // value out of the WRONG unit (e.g. duration_sec:{minutes:5} -> 5, silently treating
  // 5 minutes as 5 seconds). Fall through so a genuinely ambiguous/mis-unit object is
  // rejected by the inner schema and the model retries with a clean scalar.
  return v; // un-coercible: leave it so the inner schema rejects with the original error
}

// Number schema that also accepts the common OBJECT-wrapped scalar shapes the model emits.
// Layered: extractScalarNumber unwraps the object, then coerceNumber handles numeric strings.
export function coerceScalarNumber<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess(extractScalarNumber, coerceNumber(schema));
}

// F6: the model occasionally wraps a merge-patch in a stray envelope — `{patch:{…}}` or
// `{value:{…}}` — instead of sending the patch fields at the top level. unwrapPatch() peels a
// SINGLE such wrapper before the real schema runs, but ONLY when the wrapper is the sole key
// and its value is an object (so a legitimate top-level `value`/`patch` field — there is none
// today, but defensively — isn't clobbered). Anything else passes through untouched.
function unwrapPatch(v: unknown): unknown {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return v;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length === 1 && (keys[0] === 'patch' || keys[0] === 'value')) {
    const inner = o[keys[0] as 'patch' | 'value'];
    if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) return inner;
  }
  return v;
}

// Shared envelope: every typed merge-patch schema strips a stray {patch}/{value} wrapper before
// validating, so a new patch schema gets the same tolerance by construction (not by remembering).
function withPatchUnwrap<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess(unwrapPatch, schema);
}

// ---- UserProfile (user_profile.data) ----

export const UserProfileBasicsSchema = z
  .object({
    // F7: accept `null` for unknown age/sex (the model sends null rather than omitting). null is
    // treated as "unknown" — the merge ignores null fields, so a null never overwrites a known value.
    age: coerceNumber(z.number().int().min(8).max(110)).nullable().optional(),
    sex: z.enum(['male', 'female']).nullable().optional(),
    weight_kg: coerceNumber(z.number().min(20).max(400)).nullable().optional(),
    height_cm: coerceNumber(z.number().min(80).max(250)).nullable().optional(),
  })
  .strict();

export const UserProfileSchema = z
  .object({
    basics: UserProfileBasicsSchema.optional(),
    notes: z.string().default(''),
  })
  .strict();

export const UserProfilePatchSchema = withPatchUnwrap(
  z
    .object({
      basics: UserProfileBasicsSchema.partial().optional(),
      notes: z.string().optional(),
    })
    .strict(),
);

// ---- GoalProfile (goal_profile.data) ----

export const GoalTargetSchema = z
  .object({
    metric: z.string().min(1),
    value: z.union([z.number(), z.string()]),
    deadline: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'deadline must be YYYY-MM-DD')
      .optional(),
  })
  .strict();

export const GoalProfileSchema = z
  .object({
    statement: z.string().min(1),
    target: GoalTargetSchema.optional(),
    // Short Polish progress line (distinct from `statement`, the goal definition).
    // Surfaced in the [OTHER_GOALS] index; kept current by the close_day job.
    outcome: z.string().min(1).optional(),
  })
  .strict();

export const GoalProfilePatchSchema = withPatchUnwrap(
  z
    .object({
      statement: z.string().min(1).optional(),
      target: GoalTargetSchema.optional(),
      outcome: z.string().min(1).optional(),
    })
    .strict(),
);

// ---- PlannedPayload (plan_items.planned) ----

// Models (esp. DeepSeek) routinely send HUMAN rep-schemes into the numeric reps/rpe
// fields — "6-8"/"8-10", "max"/"maks"/"AMRAP", {amrap:true}. These used to be rejected
// (invalid_union), forcing a retry and a red "Błąd" chip (~2/3 of plan-build chips).
// normalizeRepScheme rescues the unambiguous forms BEFORE the union runs:
//  - "6-8" / "8 – 10" / "6 — 8" (hyphen/en/em dash, any spacing) -> {min,max} (swapped to min<=max)
//  - "max" / "maks" / "maksymalnie" / "amrap" / "do upadku/failu/odmowy" -> "max" sentinel
//  - {amrap:true} / {max:true} -> "max" sentinel
// "max" is a STRING (not an object): /plan's describeTarget renders a number or a {min,max}
// object and skips anything else — an object sentinel would print "undefined–undefined".
// Genuine prose ("8 na stronę", "60-70% AMRAP") is left untouched -> rejected, so it stays
// legible to the model (and belongs in target.notes — the tool description says so).
const AMRAP_RE = /^(amrap|max|maks|maksymalnie|do upadku|do failu|do odmowy)\b/i;
const RANGE_RE = /^(\d+(?:\.\d+)?)\s*[-–—]\s*(\d+(?:\.\d+)?)$/;

function normalizeRepScheme(v: unknown): unknown {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    if (o.amrap === true || o.max === true) return 'max';
    return v;
  }
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if (AMRAP_RE.test(s)) return 'max';
  const m = RANGE_RE.exec(s);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    // Models occasionally emit a reversed range ("8-6"); normalize to min<=max.
    return { min: Math.min(a, b), max: Math.max(a, b) };
  }
  return v; // clean numerics fall through to coerceNumber; garbage is rejected
}

const NumberOrRangeSchema = z.preprocess(
  normalizeRepScheme,
  z.union([
    coerceNumber(z.number()),
    z.object({ min: coerceNumber(z.number()), max: coerceNumber(z.number()) }).strict(),
    z.literal('max'),
  ]),
);

const WeightSchema = z.union([
  coerceNumber(z.number()),
  z.literal('BW'),
  z.object({ min: coerceNumber(z.number()), max: coerceNumber(z.number()) }).strict(),
]);

const ExerciseTargetSchema = z
  .object({
    // Scalar numeric fields accept an object-wrapped scalar (a whitelisted wrapper key —
    // {value}/{seconds}/{sec}/{number} — or {min,max}→midpoint) in addition to a
    // number/numeric-string; the model frequently wraps these (F4: "target.duration_sec:
    // expected number, received object"). A non-whitelisted wrapper is rejected (no generic
    // single-field lift, which could mis-unit, e.g. {minutes:5}→5 seconds).
    sets: coerceScalarNumber(z.number().int()).optional(),
    reps: NumberOrRangeSchema.optional(),
    weight_kg: WeightSchema.optional(),
    rpe: NumberOrRangeSchema.optional(),
    duration_sec: coerceScalarNumber(z.number()).optional(),
    distance_m: coerceScalarNumber(z.number()).optional(),
    pace_sec_per_km: coerceScalarNumber(z.number()).optional(),
    rest_sec: coerceScalarNumber(z.number()).optional(),
    notes: z.string().optional(),
  })
  .passthrough(); // soft schema — agent may add extra fields

export const PlannedExerciseSchema = z
  .object({
    exercise_name: z.string().min(1).max(300),
    // English kebab-case movement id authored by the agent; optional — the
    // system derives a fallback from exercise_name (src/server/exercises/slug.ts).
    exercise_slug: z.string().max(100).optional(),
    exercise_tag: z.string().optional(),
    target: ExerciseTargetSchema,
  })
  .strict();

export const PlannedBlockSchema = z
  .object({
    name: z.string().min(1),
    exercises: z.array(PlannedExerciseSchema).min(1),
  })
  .strict();

// Warmup/cooldown are guidance-only: free-text Polish instructions with a time
// budget, never logged into `actual` (spec 2026-06-12-session-details-design.md).
export const SessionGuidanceSchema = z
  .object({
    // Model-authored in add_plan_item alongside the target fields, so it gets the same
    // object-wrapped-scalar tolerance (F4) — one wrapped duration shouldn't fail the whole call.
    duration_min: coerceScalarNumber(z.number().min(0)).optional(),
    notes: z.string().min(1),
  })
  .strict();

export const PlannedPayloadSchema = z
  .object({
    title: z.string().min(1),
    type_detail: z.string().optional(),
    // No universal min(1): a rest/close_day item legitimately has zero blocks. The
    // type-conditional rule (training days need >=1 block) lives on the add_plan_item
    // input (plan.ts), where `type` is available. A block that IS present still needs
    // >=1 exercise (PlannedBlockSchema.exercises.min(1)).
    blocks: z.array(PlannedBlockSchema),
    // Model-authored scalar — same F4 object-wrapped-scalar tolerance as the target fields.
    estimated_duration_min: coerceScalarNumber(z.number().min(0)),
    warmup: SessionGuidanceSchema.optional(),
    cooldown: SessionGuidanceSchema.optional(),
    coach_notes: z.string().optional(),
  })
  .strict();

// ---- ActualPayload (plan_items.actual) ----

export const ActualSetSchema = z
  .object({
    reps: coerceNumber(z.number()).optional(),
    weight_kg: coerceNumber(z.number()).optional(),
    rpe: coerceNumber(z.number()).optional(),
    duration_sec: coerceNumber(z.number()).optional(),
    distance_m: coerceNumber(z.number()).optional(),
    pace_sec_per_km: coerceNumber(z.number()).optional(),
    notes: z.string().optional(),
  })
  .strict();

export const ActualExerciseSchema = z
  .object({
    exercise_name: z.string().min(1),
    sets: z.array(ActualSetSchema),
    skipped: z.boolean().optional(),
    // `completed` is legacy: the per-exercise "Zrobione" toggle was removed once
    // edits started autosaving, so the UI no longer writes this. Kept optional so
    // older stored payloads still validate. `notes` is current — present on drafts
    // AND final payloads.
    completed: z.boolean().optional(),
    notes: z.string().optional(),
  })
  .strict();

export const ActualBlockSchema = z
  .object({
    name: z.string().min(1),
    exercises: z.array(ActualExerciseSchema),
  })
  .strict();

export const ActualPayloadSchema = z
  .object({
    blocks: z.array(ActualBlockSchema).min(1),
    felt: z.enum(['great', 'good', 'meh', 'bad']).optional(),
    duration_min: coerceNumber(z.number()).optional(),
    user_notes: z.string().optional(),
  })
  .strict();

// ---- ChartSpec (charts.spec) ----

export const ChartMetricEnumSchema = z.enum([
  'max_weight',
  'total_volume',
  'top_set_weight',
  'reps_at_top_set',
  'max_duration_sec',
  'total_distance_m',
  'avg_pace_sec_per_km',
  'avg_rpe',
  'session_count',
]);

export const ChartMetricSchema = z.union([
  ChartMetricEnumSchema,
  z
    .object({
      custom_jsonpath: z.string().min(1),
      agg: z.enum(['max', 'min', 'avg', 'sum', 'last']),
    })
    .strict(),
]);

// F6: tolerate stray/extra keys instead of hard-rejecting. The model occasionally adds an
// UNKNOWN key (an extra flag at the wrong level); .passthrough() ignores unknowns so one stray
// key doesn't fail the whole chart definition. Known keys are still validated; the resolver only
// reads the typed fields, so a passed-through unknown is inert.
// NOTE: .passthrough() ONLY ignores unknown keys — it does NOT relax a known key's own value
// constraint. So an out-of-enum `smoothing` (a KNOWN key) would still reject the whole spec; the
// `.catch('none')` below is what makes that value fall back to a safe default instead of failing.
export const ChartSpecSchema = z
  .object({
    type: z.enum(['line', 'bar', 'scatter']),
    title: z.string().min(1),
    x_axis_label: z.string().optional(),
    y_axis_label: z.string().optional(),
    source: z
      .object({
        from: z.literal('plan_items_done'),
        filter: z
          .object({
            exercise_name: z.string().optional(),
            exercise_tag: z.string().optional(),
            date_from: z.string().optional(),
            date_to: z.string().optional(),
          })
          .passthrough()
          .optional(),
        metric: ChartMetricSchema,
        bucket: z.enum(['session', 'day', 'week', 'month']),
        // An out-of-enum smoothing value falls back to 'none' (coerce, don't reject) so one
        // bad flag doesn't fail the whole chart_define; absent stays absent (.optional outside).
        smoothing: z.enum(['none', 'ema7', 'ema14']).catch('none').optional(),
      })
      .passthrough(),
  })
  .passthrough();

// Inferred TS types — import these elsewhere instead of redeclaring shapes.
export type UserProfile = z.infer<typeof UserProfileSchema>;
export type UserProfilePatch = z.infer<typeof UserProfilePatchSchema>;
export type GoalProfile = z.infer<typeof GoalProfileSchema>;
export type GoalProfilePatch = z.infer<typeof GoalProfilePatchSchema>;
export type PlannedPayload = z.infer<typeof PlannedPayloadSchema>;
export type ActualPayload = z.infer<typeof ActualPayloadSchema>;
export type ChartSpec = z.infer<typeof ChartSpecSchema>;
