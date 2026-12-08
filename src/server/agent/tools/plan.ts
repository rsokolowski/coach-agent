import { Type, type Schema } from '@google/genai';
import { and, asc, desc, eq, gte, lte, ne } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { planItems, PLAN_ITEM_TRAINING_TYPES } from '@/server/db/schema';
import { PlannedPayloadSchema, coerceNumber, type PlannedPayload } from '@/server/agent/shapes';
import { resolvePlannedDate, describeResolvedDate } from '@/server/agent/context';
import { validatePlanMutation } from '@/server/agent/safety';
import { getPriorExerciseLoads, countTrainingDaysInWeek } from '@/server/db/queries';
import { triggerExerciseResearch } from '@/server/exercises/trigger';
import { z } from 'zod';
import type { ToolDef } from '@/server/agent/types';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const PLAN_TYPES = ['work', 'mobility', 'cardio', 'rest', 'close_day', 'custom'] as const;

// The model addresses days by date but the day-scoped tools key on plan_item uuids.
// Accept a uuid OR a date SPEC (a YYYY-MM-DD date, a weekday, or a relative day like
// jutro/+N — the same forms add_plan_item takes). A bare non-empty string passes the
// schema; the spec is resolved to a concrete date server-side in execute() (an
// unrecognized spec is rejected there with a clear message), so update/delete address
// days exactly like add does. Kept non-empty here rather than regex-gated so a weekday
// fails with the resolver's helpful message, not an opaque regex mismatch.
export const idOrDate = z.string().min(1, 'id is required');

// Map a day-scoped tool's `id` argument to the value resolvePlanItem keys on: a uuid is
// passed through; anything else is treated as a date SPEC and resolved against `now`
// (USER_TZ) into a concrete YYYY-MM-DD, so update/delete accept weekday/jutro/+N exactly
// like add_plan_item. Returns null for an unrecognized spec; callers surface a clear error.
export function resolveIdOrDateSpec(idArg: string, now: Date): string | null {
  if (UUID_RE.test(idArg)) return idArg;
  return resolvePlannedDate(idArg, now);
}

// Resolve a day-scoped plan item from either its uuid or its date, scoped to the
// active goal. By uuid: load by id (the historical access path). By date: the day's
// item for (goalId, plannedDate) — the same DB-unique target add_plan_item upserts on.
// Returns null on no match; callers surface the usual not-found error.
export async function resolvePlanItem(goalId: string, idOrDateValue: string) {
  const conds = DATE_RE.test(idOrDateValue)
    ? and(eq(planItems.goalId, goalId), eq(planItems.plannedDate, idOrDateValue))
    : eq(planItems.id, idOrDateValue);
  const rows = await db.select().from(planItems).where(conds).limit(1);
  const row = rows[0];
  // A uuid lookup isn't goal-scoped in the query (id is globally unique), so re-check
  // ownership here — same scoping the prior by-id code enforced.
  if (!row || row.goalId !== goalId) return null;
  return row;
}
// Training types need >=1 exercise block; rest/close_day legitimately have none.
// Typed as ReadonlySet<string> so it accepts both the parsed enum (add path) and a
// raw DB `type` column (update path) without a cast. Sourced from the single
// PLAN_ITEM_TRAINING_TYPES constant in schema.ts so the safety-validator week-count
// query and this guard always agree on which types carry exercises.
export const TRAINING_TYPES: ReadonlySet<string> = new Set(PLAN_ITEM_TRAINING_TYPES);

const EMPTY_TRAINING_BLOCKS_MSG =
  'a training plan day (work/mobility/cardio/custom) needs at least one block; only rest/close_day may have empty blocks';

// `target` addresses the day: a literal YYYY-MM-DD, a Polish/English weekday
// (pon/wt/śr/…/full names), a relative spec (dziś/jutro/pojutrze/+N), or an existing
// plan-item uuid. A date spec is resolved server-side in execute() via resolvePlannedDate
// (against "now" in USER_TZ) — a weekday resolves to its next occurrence ≥ today — so the
// model never does weekday→date arithmetic (F5). Kept as a plain non-empty string; the
// unrecognized-spec case is rejected in execute() with a clear, YYYY-MM-DD-mentioning message.
export const SetPlanDayInputSchema = z
  .object({
    target: idOrDate,
    type: z.enum(PLAN_TYPES).optional(),
    planned: PlannedPayloadSchema.optional(),
    coach_notes: z.string().optional(),
  })
  .strict()
  // "Create needs type+planned; an edit can be partial" can't be a static rule (planned is
  // optional so a coach_notes-only edit is legal) — it's a per-existence runtime check in
  // execute(). Here we only reject a no-op call that would change nothing.
  .refine((v) => v.type !== undefined || v.planned !== undefined || v.coach_notes !== undefined, {
    message: 'pass at least one of type, planned, or coach_notes',
  });

export const DeleteInputSchema = z.object({ id: idOrDate }).strict();

const guidanceSchema: Schema = {
  type: Type.OBJECT,
  description:
    'Guidance-only section (Polish free text, newline-separated steps) with a time budget in minutes. Rendered to the user; never logged.',
  properties: {
    duration_min: { type: Type.NUMBER },
    notes: { type: Type.STRING },
  },
  required: ['notes'],
};

const plannedSchema: Schema = {
  type: Type.OBJECT,
  description:
    'Typed planned payload: title (Polish), blocks of exercises with targets, estimated_duration_min, optional warmup/cooldown guidance, optional coach_notes shown to the user.',
  properties: {
    title: { type: Type.STRING },
    type_detail: { type: Type.STRING },
    blocks: {
      type: Type.ARRAY,
      description:
        "All of the day's work — one plan item per day, so intra-day variety (e.g. AM/PM sessions, circuits) goes into multiple blocks, never a second item.",
      // No minItems: the >=1-block requirement is type-conditional (AddInputSchema's
      // refinement enforces it for training types only). A rest/close_day item sends
      // blocks: [] — present but empty. blocks[].exercises keeps its minItems below.
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING },
          exercises: {
            type: Type.ARRAY,
            // Mirror PlannedBlockSchema.exercises.min(1): each block needs >=1 exercise.
            minItems: '1',
            items: {
              type: Type.OBJECT,
              properties: {
                exercise_name: {
                  type: Type.STRING,
                  description:
                    'Canonical, searchable Polish name of the MOVEMENT — this text is used both to search for the technique video and to verify the match, so keep it the common movement name (e.g. "Pompki klasyczne", "Pike push-up", "Podciąganie nachwytem"); an optional alt/English name in parentheses is fine. Put setup, equipment, tempo, side order, and variation detail in target.notes, NOT here.',
                },
                exercise_slug: {
                  type: Type.STRING,
                  description:
                    'Stable English kebab-case movement id (e.g. pull-up-overhand, pike-push-up, dead-hang). Reuse the SAME slug for the same movement across days, weeks, and rewrites; reps/tempo/load/sets changes do NOT change it, but a movement variation gets its own (pull-up-l-sit). Keys the global technique-video library, so a new slug means a redundant research run.',
                },
                exercise_tag: { type: Type.STRING },
                target: {
                  type: Type.OBJECT,
                  description:
                    'Soft schema. NUMERIC fields take a number or a {min,max} range object — for reps/rpe you may also send "max" for an AMRAP / max-effort set. ' +
                    'NEVER put a string like "6-8", "8-10", "8 na stronę", "20-30 sek" or "60-70% AMRAP" in a numeric field: send {min:6,max:8} for a range, "max" for AMRAP, and put ALL rep-scheme prose (per-side counts, %-of-1RM, tempo, "z gumą", "do upadku") in target.notes. ' +
                    'Common fields: sets, reps, weight_kg ("BW" allowed), rpe, duration_sec, distance_m, pace_sec_per_km, rest_sec, notes.',
                },
              },
              required: ['exercise_name', 'target'],
            },
          },
        },
        required: ['name', 'exercises'],
      },
    },
    estimated_duration_min: { type: Type.NUMBER },
    warmup: guidanceSchema,
    cooldown: guidanceSchema,
    coach_notes: { type: Type.STRING },
  },
  // Mirror the Zod validator (PlannedPayloadSchema): title/blocks/estimated_duration_min
  // are mandatory keys. `blocks` must be present (a rest day sends an empty array);
  // the >=1-block requirement for training types is enforced by AddInputSchema's
  // type-conditional refinement, not here.
  required: ['title', 'blocks', 'estimated_duration_min'],
};

export const setPlanDayTool: ToolDef = {
  name: 'set_plan_day',
  description:
    "Create or edit the plan for ONE day of the active goal (one item per day). `target` picks the day (a date or an existing item's id). Three uses: (1) CREATE or fully REPLACE a day — pass `type` AND a complete `planned` payload (title + blocks of exercises with targets); it replaces the day's plan wholesale and drops any in-progress log draft. (2) Tweak only the coach note — pass just `coach_notes` and OMIT `planned`; the stored plan and any in-progress log are preserved. (3) Change a day's `type` (e.g. to 'rest' with empty blocks — the way to mark an intentional day off). Creating a brand-new day REQUIRES both `type` and `planned`. Re-running is safe — it replaces the day, never duplicates. If the day is already logged (status done), this refuses — use update_past_session to correct a logged session.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      target: {
        type: Type.STRING,
        description:
          'The day to set: a YYYY-MM-DD local date, a weekday name (pon/wt/śr/czw/pt/sob/nd, or ' +
          'full Polish/English), a relative day (dziś/jutro/pojutrze/+N), OR an existing plan-item ' +
          'uuid. Resolved server-side — a weekday resolves to its NEXT occurrence INCLUDING today: ' +
          "on a Friday, 'pt' means TODAY, not next Friday. So when laying out several specific days " +
          '(e.g. a whole weekly schedule), pass explicit YYYY-MM-DD dates copied from your [PLAN] / ' +
          "[TEN TYDZIEŃ] window — do NOT use weekday names for a multi-day layout, and never compute dates yourself. " +
          'The result echoes back the resolved `date`, `weekday`, and `today` — check it matches the day you meant.',
      },
      type: { type: Type.STRING, description: "'work' | 'mobility' | 'cardio' | 'rest' | 'close_day' | 'custom'. Required when creating a new day." },
      planned: plannedSchema,
      coach_notes: { type: Type.STRING, description: 'Shown to the user in the plan card; explain why this session. Send alone (omit planned) to tweak only the note.' },
    },
    required: ['target'],
  },
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal — create one first with create_goal');
    const parsed = SetPlanDayInputSchema.parse(input);
    const now = ctx.now ?? new Date();
    // Resolve the model's target to a uuid (passed through) or a concrete YYYY-MM-DD server-side
    // against the turn's "now" (USER_TZ) — same forward window [TEN TYDZIEŃ] lists, so a weekday
    // resolves to exactly the date the model saw. An unrecognized spec is rejected clearly.
    const resolved = resolveIdOrDateSpec(parsed.target, now);
    if (!resolved) {
      throw new Error(
        `could not resolve "${parsed.target}" — pass a plan_item uuid, a YYYY-MM-DD date, a weekday (pon/wt/śr/czw/pt/sob/nd), or a relative day (dziś/jutro/+N)`,
      );
    }
    const existing = await resolvePlanItem(ctx.activeGoalId, resolved);

    // ---- CREATE: no row for this day yet. Needs type + planned; a uuid target that
    // matches nothing can't be created at an arbitrary id.
    if (!existing) {
      if (!DATE_RE.test(resolved)) {
        throw new Error(`plan item not found: ${parsed.target}`);
      }
      if (!parsed.type || !parsed.planned) {
        return { error: 'creating a new day needs both `type` and a full `planned` payload (title + blocks)' };
      }
      if (TRAINING_TYPES.has(parsed.type) && parsed.planned.blocks.length === 0) {
        return { error: EMPTY_TRAINING_BLOCKS_MSG };
      }
      const finalPlanned = parsed.coach_notes
        ? { ...parsed.planned, coach_notes: parsed.coach_notes }
        : parsed.planned;
      // Deterministic safety backstop (training items only). The week-count excludes this
      // date and we add it back as +1 — the upsert hasn't run yet.
      if (TRAINING_TYPES.has(parsed.type)) {
        const [priorLoadBySlug, otherTrainingDays] = await Promise.all([
          getPriorExerciseLoads(ctx.activeGoalId, resolved),
          countTrainingDaysInWeek(ctx.activeGoalId, resolved),
        ]);
        const reason = validatePlanMutation({
          planned: finalPlanned,
          priorLoadBySlug,
          trainingDaysInWeek: otherTrainingDays + 1,
        });
        if (reason) return { error: reason }; // loop surfaces this → model self-corrects
      }
      // One plan item per (goal, date), DB-enforced. Upsert so a race (a concurrent create
      // for the same day between our SELECT and INSERT) replaces rather than duplicates —
      // but never clobbers a finalized session (setWhere), and clears any stale draft.
      const rows = await db
        .insert(planItems)
        .values({
          goalId: ctx.activeGoalId,
          plannedDate: resolved,
          type: parsed.type,
          status: 'planned',
          planned: finalPlanned,
        })
        .onConflictDoUpdate({
          target: [planItems.goalId, planItems.plannedDate],
          set: { type: parsed.type, status: 'planned', planned: finalPlanned, actual: null, updatedAt: new Date() },
          setWhere: ne(planItems.status, 'done'),
        })
        .returning({ id: planItems.id });
      const id = rows[0]?.id;
      if (!id) {
        throw new Error(
          `a finalized session already exists for ${resolved} — it's logged; use update_past_session to correct it, or pick another date`,
        );
      }
      await triggerExerciseResearch(ctx.userId, finalPlanned, parsed.type);
      // Echo the resolved calendar date + weekday so the model sees exactly which day it
      // just wrote (a weekday/relative target resolves server-side) and can self-correct.
      return { ok: true, id, ...describeResolvedDate(resolved, now) };
    }

    // ---- EXISTING row.
    if (existing.status === 'done') {
      throw new Error('this day is already logged (done) — use update_past_session to correct a logged session, not set_plan_day');
    }
    const effectiveType = parsed.type ?? existing.type;

    // REPLACE: a new `planned` supersedes the stored payload wholesale and drops any
    // in-progress draft in `actual` (it was keyed to the old plan). Same block + safety
    // guards as the create path, against the EXISTING day's baseline.
    if (parsed.planned) {
      if (TRAINING_TYPES.has(effectiveType) && parsed.planned.blocks.length === 0) {
        return { error: EMPTY_TRAINING_BLOCKS_MSG };
      }
      if (TRAINING_TYPES.has(effectiveType)) {
        const [priorLoadBySlug, otherTrainingDays] = await Promise.all([
          getPriorExerciseLoads(ctx.activeGoalId, existing.plannedDate),
          countTrainingDaysInWeek(ctx.activeGoalId, existing.plannedDate),
        ]);
        const reason = validatePlanMutation({
          planned: parsed.planned,
          priorLoadBySlug,
          trainingDaysInWeek: otherTrainingDays + 1,
        });
        if (reason) return { error: reason };
      }
      const nextPlanned: Record<string, unknown> = { ...parsed.planned };
      if (parsed.coach_notes !== undefined) nextPlanned.coach_notes = parsed.coach_notes;
      // Re-plan resets status to 'planned' so re-planning a previously 'skipped' day makes it
      // trainable again (a logged 'done' day is guarded out above). Mirrors the create/upsert path.
      await db
        .update(planItems)
        .set({ type: effectiveType, status: 'planned', planned: nextPlanned, actual: null, updatedAt: new Date() })
        .where(eq(planItems.id, existing.id));
      await triggerExerciseResearch(ctx.userId, nextPlanned as PlannedPayload, effectiveType);
      return { ok: true, id: existing.id, ...describeResolvedDate(existing.plannedDate, now) };
    }

    // NOTES-ONLY / TYPE-ONLY: keep the stored `planned` and PRESERVE the in-progress
    // `actual` draft; only touch coach_notes and/or type. No re-research (exercises unchanged).
    const currentPlanned = (existing.planned as Record<string, unknown>) ?? {};
    const currentBlocks = (currentPlanned.blocks as unknown[] | undefined) ?? [];
    if (parsed.type && TRAINING_TYPES.has(parsed.type) && currentBlocks.length === 0) {
      return { error: 'changing this day to a training type needs a `planned` payload with at least one block' };
    }
    // Converting a day to a non-training type (rest/close_day) must not leave stale exercise
    // blocks or an in-progress log draft behind — such a day carries neither. (A training→training
    // coach_notes tweak keeps both, preserving the draft.)
    const toNonTraining = !TRAINING_TYPES.has(effectiveType);
    const nextPlanned: Record<string, unknown> = { ...currentPlanned };
    if (toNonTraining) nextPlanned.blocks = [];
    if (parsed.coach_notes !== undefined) nextPlanned.coach_notes = parsed.coach_notes;
    await db
      .update(planItems)
      .set({
        type: effectiveType,
        planned: nextPlanned,
        ...(toNonTraining ? { actual: null } : {}),
        updatedAt: new Date(),
      })
      .where(eq(planItems.id, existing.id));
    return { ok: true, id: existing.id, ...describeResolvedDate(existing.plannedDate, now) };
  },
};

export const deletePlanItemTool: ToolDef = {
  name: 'delete_plan_item',
  description:
    "Delete a planned plan item. Only allowed when status='planned' (never delete a logged session). Use this only to remove a day you created by mistake or did not mean to create — NOT to turn a training day into a day off. To make a day a rest day, call set_plan_day(type:'rest') for that date (it replaces the day's item) so the day still renders as a rest card instead of vanishing.",
  parameters: {
    type: Type.OBJECT,
    properties: { id: { type: Type.STRING, description: "plan-item UUID, or a day spec for that day's item — a YYYY-MM-DD date (any past/future day), a weekday (resolved forward to its next occurrence >= today, so a weekday equal to today's resolves to TODAY), or dziś/jutro/+N. Prefer an explicit YYYY-MM-DD date. The result echoes the resolved `date`/`weekday` — verify it's the day you meant." } },
    required: ['id'],
  },
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal — create one first with create_goal');
    const parsed = DeleteInputSchema.parse(input);
    const now = ctx.now ?? new Date();

    const resolvedId = resolveIdOrDateSpec(parsed.id, now);
    if (!resolvedId) {
      throw new Error(
        `could not resolve "${parsed.id}" — pass a plan_item uuid, a YYYY-MM-DD date, a weekday (pon/wt/śr/czw/pt/sob/nd), or a relative day (dziś/jutro/+N)`,
      );
    }
    const existing = await resolvePlanItem(ctx.activeGoalId, resolvedId);
    if (!existing) {
      throw new Error(`plan item not found: ${parsed.id}`);
    }
    if (existing.status === 'done') {
      throw new Error('plan item is already done — cannot delete');
    }
    await db.delete(planItems).where(eq(planItems.id, existing.id));
    return { ok: true, ...describeResolvedDate(existing.plannedDate, now) };
  },
};

export const QueryPlanItemsInputSchema = z
  .object({
    id: idOrDate.optional(),
    date_from: z.string().regex(DATE_RE).optional(),
    date_to: z.string().regex(DATE_RE).optional(),
    status: z.enum(['planned', 'done', 'skipped']).optional(),
    exercise_name: z.string().optional(),
    limit: coerceNumber(z.number().int().min(1).max(100)).optional(),
  })
  .strict();

function payloadHasExercise(payload: unknown, name: string): boolean {
  const blocks = (payload as { blocks?: { exercises?: { exercise_name?: string }[] }[] } | null)?.blocks ?? [];
  return blocks.some((b) => (b.exercises ?? []).some((ex) => ex.exercise_name === name));
}

export const queryPlanItemsTool: ToolDef = {
  name: 'query_plan_items',
  description:
    "Read plan items / sessions for the active goal — one tool for single-item, range, and recent-session lookups. Pass `id` to fetch ONE item's full payload (planned + actual) by uuid or date — do this before editing a day with set_plan_day. Otherwise it returns a filtered list: `date_from`/`date_to` for a range (chronological), `status` ('done' = completed sessions), `exercise_name` to keep only items containing that exercise. With no date range, rows come newest-first (default 50) — so `{ status: 'done', limit: 5 }` is the last 5 sessions; a date range returns the whole span in chronological order.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      id: { type: Type.STRING, description: "Fetch a single item by plan-item uuid OR a date (YYYY-MM-DD, a weekday resolved forward to its next occurrence incl. today, or dziś/jutro/+N). When set, the other filters are ignored." },
      date_from: { type: Type.STRING, description: 'YYYY-MM-DD inclusive lower bound.' },
      date_to: { type: Type.STRING, description: 'YYYY-MM-DD inclusive upper bound.' },
      status: { type: Type.STRING, description: "'planned' | 'done' | 'skipped'. 'done' = completed sessions." },
      exercise_name: { type: Type.STRING, description: 'Keep only items whose planned or logged exercises include this name.' },
      limit: { type: Type.NUMBER, description: 'Max rows (1..100, default 50).' },
    },
  },
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal');
    const parsed = QueryPlanItemsInputSchema.parse(input);

    // Single-item lookup by id/date short-circuits the filters (returns [] or one row).
    if (parsed.id !== undefined) {
      const resolved = resolveIdOrDateSpec(parsed.id, ctx.now ?? new Date());
      if (!resolved) {
        throw new Error(
          `could not resolve "${parsed.id}" — pass a plan_item uuid, a YYYY-MM-DD date, a weekday (pon/wt/śr/czw/pt/sob/nd), or a relative day (dziś/jutro/+N)`,
        );
      }
      const row = await resolvePlanItem(ctx.activeGoalId, resolved);
      return row ? [row] : [];
    }

    const conds = [eq(planItems.goalId, ctx.activeGoalId)];
    if (parsed.date_from) conds.push(gte(planItems.plannedDate, parsed.date_from));
    if (parsed.date_to) conds.push(lte(planItems.plannedDate, parsed.date_to));
    if (parsed.status) conds.push(eq(planItems.status, parsed.status));

    // A date range reads chronologically (ascending); an open-ended query is newest-first
    // so `{ status:'done', limit:N }` yields the last N sessions.
    const hasRange = parsed.date_from !== undefined || parsed.date_to !== undefined;
    // Open-ended queries return the 50 most-recent rows by default; a date range is already
    // bounded, so it defaults to a high cap that won't silently drop the newest days of a
    // normal span (the old list_plan_items returned every row in range).
    const effLimit = parsed.limit ?? (hasRange ? 366 : 50);
    const rows = await db
      .select()
      .from(planItems)
      .where(and(...conds))
      .orderBy(hasRange ? asc(planItems.plannedDate) : desc(planItems.plannedDate))
      .limit(effLimit);

    if (!parsed.exercise_name) return rows;
    const name = parsed.exercise_name;
    return rows.filter((r) => payloadHasExercise(r.planned, name) || payloadHasExercise(r.actual, name));
  },
};
