import { Type, type Schema } from '@google/genai';
import { and, eq } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { charts } from '@/server/db/schema';
import { ChartSpecSchema, type ChartSpec } from '@/server/agent/shapes';
import { resolveChartData } from '@/server/charts/resolver';
import { z } from 'zod';
import type { ToolDef } from '@/server/agent/types';

export const DefineInput = z.object({ name: z.string().min(1), spec: ChartSpecSchema }).strict();
export const DeleteInput = z.object({ id: z.string().uuid() }).strict();
export const GetDataInput = z.object({ chart_id: z.string().uuid() }).strict();

const chartSpecSchemaForGemini: Schema = {
  type: Type.OBJECT,
  description: 'Chart spec — see system prompt for the full schema.',
  properties: {
    type: { type: Type.STRING, description: "'line' | 'bar' | 'scatter'" },
    title: { type: Type.STRING, description: 'Polish title.' },
    x_axis_label: { type: Type.STRING },
    y_axis_label: { type: Type.STRING },
    source: {
      type: Type.OBJECT,
      properties: {
        from: { type: Type.STRING, description: "Only 'plan_items_done' in v1." },
        filter: {
          type: Type.OBJECT,
          properties: {
            exercise_name: { type: Type.STRING },
            exercise_tag: { type: Type.STRING },
            date_from: { type: Type.STRING },
            date_to: { type: Type.STRING },
          },
        },
        metric: {
          type: Type.STRING,
          description:
            "One of: max_weight, top_set_weight, reps_at_top_set, total_volume, session_count, avg_rpe. (Other v1 metrics not yet implemented.)",
        },
        bucket: { type: Type.STRING, description: "'session' | 'day' | 'week' | 'month'" },
        smoothing: { type: Type.STRING, description: "'none' | 'ema7' | 'ema14'" },
      },
      // Mirror ChartSpecSchema.source: from/metric/bucket are mandatory; filter and
      // smoothing are optional. (`metric` is a string|object union in Zod, modeled as
      // STRING here.)
      required: ['from', 'metric', 'bucket'],
    },
  },
  // Mirror ChartSpecSchema: type/title/source are mandatory; the axis labels optional.
  required: ['type', 'title', 'source'],
};

export const chartDefineTool: ToolDef = {
  name: 'chart_define',
  description:
    "Define OR update a chart for the active goal — idempotent by name: re-calling with an existing chart's name REPLACES that chart's spec, so this is also how you edit a chart. Specify the metric, bucketing, and optional filter. The server resolves chart data from plan_items.actual on demand.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      name: { type: Type.STRING, description: 'Polish chart name.' },
      spec: chartSpecSchemaForGemini,
    },
    required: ['name', 'spec'],
  },
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal');
    const parsed = DefineInput.parse(input);
    // Idempotent under close_day re-run (§16 M1): `charts` has no natural unique key, so a
    // bare INSERT would duplicate the chart every time a recovered close_day replays the
    // prompt (the model has a fresh transcript → re-calls chart_define).
    // Dedupe by (goalId, name): update the existing same-named chart's spec, else insert.
    // The re-run case (the M1 target) is race-free: close_day and chat_turn are serialized
    // job types, each holding the per-user execution advisory lock (design Z) across its whole
    // run, so a same-user re-claim can't overlap another flow. Chat turns additionally can't
    // run concurrently per user (the one-active-chat unique index). NOTE: this read-then-write
    // is still not atomic in general — a DB-level guard would need a (goalId, name) unique
    // index, deferred because prod may already hold duplicate-named charts that would block the
    // index creation.
    const existing = await db
      .select({ id: charts.id })
      .from(charts)
      .where(and(eq(charts.goalId, ctx.activeGoalId), eq(charts.name, parsed.name)))
      .limit(1);
    const existingId = existing[0]?.id;
    if (existingId) {
      await db
        .update(charts)
        .set({ spec: parsed.spec, updatedAt: new Date() })
        .where(eq(charts.id, existingId));
      return { ok: true, id: existingId };
    }
    const inserted = await db
      .insert(charts)
      .values({ goalId: ctx.activeGoalId, name: parsed.name, spec: parsed.spec })
      .returning({ id: charts.id });
    return { ok: true, id: inserted[0]?.id };
  },
};

export const chartDeleteTool: ToolDef = {
  name: 'chart_delete',
  description: "Delete a chart from the active goal.",
  parameters: {
    type: Type.OBJECT,
    properties: { id: { type: Type.STRING, description: 'chart uuid' } },
    required: ['id'],
  },
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal');
    const { id } = DeleteInput.parse(input);
    const rows = await db.select().from(charts).where(eq(charts.id, id)).limit(1);
    const existing = rows[0];
    if (!existing || existing.goalId !== ctx.activeGoalId) {
      throw new Error(`chart not found: ${id}`);
    }
    await db.delete(charts).where(eq(charts.id, id));
    return { ok: true };
  },
};

export const getChartDataTool: ToolDef = {
  name: 'get_chart_data',
  description:
    "Resolve a chart's time-series data from plan_items.actual. Returns [{ t, val }]. Use when you need to reason about progress numerically.",
  parameters: {
    type: Type.OBJECT,
    properties: { chart_id: { type: Type.STRING, description: 'chart uuid' } },
    required: ['chart_id'],
  },
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal');
    const { chart_id } = GetDataInput.parse(input);
    const rows = await db.select().from(charts).where(eq(charts.id, chart_id)).limit(1);
    const existing = rows[0];
    if (!existing || existing.goalId !== ctx.activeGoalId) {
      throw new Error(`chart not found: ${chart_id}`);
    }
    const data = await resolveChartData(ctx.activeGoalId, existing.spec as ChartSpec);
    return { data };
  },
};
