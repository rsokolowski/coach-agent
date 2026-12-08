import { sql } from 'drizzle-orm';
import { db } from '@/server/db/client';
import type { ChartSpec } from '@/server/agent/shapes';

type SeriesPoint = { t: string; val: number | null };

const SUPPORTED_METRICS = new Set([
  'max_weight',
  'top_set_weight',
  'reps_at_top_set',
  'total_volume',
  'session_count',
  'avg_rpe',
]);

export async function resolveChartData(goalId: string, spec: ChartSpec): Promise<SeriesPoint[]> {
  const { source } = spec;

  if (typeof source.metric !== 'string') {
    throw new Error('custom_jsonpath metric is not yet implemented in v1');
  }
  if (!SUPPORTED_METRICS.has(source.metric)) {
    throw new Error(`metric "${source.metric}" is not yet implemented in v1`);
  }

  // Build the bucket-key expression. One plan item per day, so 'session' and 'day'
  // are the same bucket — both key on the date.
  const bucketKey =
    source.bucket === 'session' || source.bucket === 'day'
      ? sql`to_char(pi.planned_date, 'YYYY-MM-DD')`
      : source.bucket === 'week'
        ? sql`to_char(date_trunc('week', pi.planned_date), 'YYYY-MM-DD')`
        : sql`to_char(date_trunc('month', pi.planned_date), 'YYYY-MM')`;

  // Filter clauses
  const exFilter = source.filter?.exercise_name
    ? sql`AND ex->>'exercise_name' = ${source.filter.exercise_name}`
    : sql``;
  const tagFilter = source.filter?.exercise_tag
    ? sql`AND ex->>'exercise_tag' = ${source.filter.exercise_tag}`
    : sql``;
  const dateFromFilter = source.filter?.date_from
    ? sql`AND pi.planned_date >= ${source.filter.date_from}::date`
    : sql``;
  const dateToFilter = source.filter?.date_to
    ? sql`AND pi.planned_date <= ${source.filter.date_to}::date`
    : sql``;

  if (source.metric === 'session_count') {
    const q = sql`
      SELECT ${bucketKey} AS t, COUNT(DISTINCT pi.id)::float AS val
      FROM plan_items pi
      WHERE pi.goal_id = ${goalId}
        AND pi.status = 'done'
        ${dateFromFilter}
        ${dateToFilter}
      GROUP BY t
      ORDER BY t ASC
    `;
    const { rows } = (await db.execute(q)) as { rows: SeriesPoint[] };
    return rows;
  }

  const valueExpr =
    source.metric === 'max_weight' || source.metric === 'top_set_weight'
      ? sql`MAX((s->>'weight_kg')::float)`
      : source.metric === 'reps_at_top_set'
        ? sql`(
            ARRAY_AGG((s->>'reps')::int ORDER BY (s->>'weight_kg')::float DESC NULLS LAST)
          )[1]::float`
        : source.metric === 'total_volume'
          ? sql`SUM(COALESCE((s->>'weight_kg')::float, 0) * COALESCE((s->>'reps')::int, 0))`
          : sql`AVG((s->>'rpe')::float)`; // avg_rpe

  const q = sql`
    SELECT ${bucketKey} AS t, ${valueExpr} AS val
    FROM plan_items pi
    CROSS JOIN LATERAL jsonb_array_elements(pi.actual -> 'blocks') AS blk
    CROSS JOIN LATERAL jsonb_array_elements(blk -> 'exercises') AS ex
    CROSS JOIN LATERAL jsonb_array_elements(ex -> 'sets') AS s
    WHERE pi.goal_id = ${goalId}
      AND pi.status = 'done'
      ${exFilter}
      ${tagFilter}
      ${dateFromFilter}
      ${dateToFilter}
    GROUP BY t
    ORDER BY t ASC
  `;

  const { rows } = (await db.execute(q)) as { rows: SeriesPoint[] };
  return rows;
}
