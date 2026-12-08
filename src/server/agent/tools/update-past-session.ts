import { Type, type Schema } from '@google/genai';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/server/db/client';
import { planItems } from '@/server/db/schema';
import { ActualPayloadSchema } from '@/server/agent/shapes';
import { idOrDate, resolveIdOrDateSpec, resolvePlanItem } from '@/server/agent/tools/plan';
import { todayLocalIso } from '@/lib/format';
import type { ToolDef } from '@/server/agent/types';

export const UpdatePastSessionInput = z
  .object({
    id: idOrDate,
    status: z.enum(['done', 'skipped']),
    actual: ActualPayloadSchema.optional(),
  })
  .strict();

// Mirrors ActualPayloadSchema (shapes.ts). The runtime zod schema is the source of
// truth and the hard gate; this Gemini-facing schema exists so the model produces the
// right shape on the first try. A bare propertyless Type.OBJECT here left the model
// guessing `exercises: [<number>]` and retrying with different numbers (audit 311-315).
const actualSchema: Schema = {
  type: Type.OBJECT,
  description: 'Corrected actual payload (same shape the session logger produces).',
  properties: {
    blocks: {
      type: Type.ARRAY,
      // Mirror ActualPayloadSchema.blocks.min(1): a block-less payload is Zod-rejected.
      // (The nested blocks[].exercises array is allowed empty in Zod, so no minItems.)
      minItems: '1',
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING },
          exercises: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                exercise_name: { type: Type.STRING },
                sets: {
                  type: Type.ARRAY,
                  description:
                    'One entry per performed set. Soft schema; common fields: reps, weight_kg, rpe, duration_sec, distance_m, pace_sec_per_km, notes.',
                  items: { type: Type.OBJECT },
                },
                skipped: { type: Type.BOOLEAN },
                completed: { type: Type.BOOLEAN },
                notes: { type: Type.STRING },
              },
              required: ['exercise_name', 'sets'],
            },
          },
        },
        required: ['name', 'exercises'],
      },
    },
    felt: { type: Type.STRING, description: "'great' | 'good' | 'meh' | 'bad'" },
    duration_min: { type: Type.NUMBER },
    user_notes: { type: Type.STRING },
  },
  // Mirror ActualPayloadSchema: blocks is the only mandatory field (felt/duration_min/
  // user_notes optional). The whole `actual` object is itself optional on the tool.
  required: ['blocks'],
};

export const updatePastSessionTool: ToolDef = {
  name: 'update_past_session',
  description:
    "Correct the recorded outcome of a past plan item so history reflects what the user actually did. Set status to 'skipped' when the user reports they did not train (this also clears any pre-filled actual), or 'done' with a corrected `actual` payload for partial/different work. From chat, only days before today are reconcilable (today's session may still be in progress). Never use on future items; use set_plan_day for re-planning.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      id: { type: Type.STRING, description: "plan-item UUID or a YYYY-MM-DD date — a PAST day only (no weekday/relative spec, which resolves forward and is rejected here)." },
      status: { type: Type.STRING, description: "'done' | 'skipped'" },
      actual: {
        ...actualSchema,
        description:
          'Corrected actual payload (same shape the session logger produces). Omit to keep the stored one (done) or clear it (skipped).',
      },
    },
    required: ['id', 'status'],
  },
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal');
    const parsed = UpdatePastSessionInput.parse(input);

    const resolvedId = resolveIdOrDateSpec(parsed.id, ctx.now ?? new Date());
    if (!resolvedId) {
      throw new Error(
        `could not resolve "${parsed.id}" — pass a plan_item uuid, a YYYY-MM-DD date, a weekday (pon/wt/śr/czw/pt/sob/nd), or a relative day (dziś/jutro/+N)`,
      );
    }
    const existing = await resolvePlanItem(ctx.activeGoalId, resolvedId);
    if (!existing) {
      throw new Error(`plan item not found: ${parsed.id}`);
    }
    if (existing.plannedDate > todayLocalIso()) {
      throw new Error('cannot reconcile a future plan item — use set_plan_day instead');
    }
    // In chat, only fully past days are reconcilable — today's session is still in
    // progress and its log belongs to the user UI. Background close/review jobs may
    // reconcile today.
    if (ctx.invocationContext === 'chat' && existing.plannedDate === todayLocalIso()) {
      throw new Error('cannot reconcile today from chat — the user may still train today; only past days');
    }

    // skipped without an explicit actual wipes any fabricated/pre-filled log;
    // done without one keeps what the user logged.
    const actualPatch =
      parsed.actual !== undefined
        ? { actual: parsed.actual }
        : parsed.status === 'skipped'
          ? { actual: null }
          : {};

    await db
      .update(planItems)
      .set({
        status: parsed.status,
        ...actualPatch,
        // A never-logged item marked done gets a timestamp derived from its planned
        // day (noon UTC ≈ early afternoon in Europe/Warsaw), not "now" — a late
        // reconcile must not surface as the most recent session in completedAt-
        // ordered views like get_recent_sessions.
        completedAt:
          parsed.status === 'done'
            ? (existing.completedAt ?? new Date(`${existing.plannedDate}T12:00:00Z`))
            : null,
        updatedAt: new Date(),
      })
      .where(eq(planItems.id, existing.id));

    return { ok: true };
  },
};
