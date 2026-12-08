import type { NextRequest } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { auth } from '@/server/auth';
import { db } from '@/server/db/client';
import { charts, goals } from '@/server/db/schema';
import { resolveChartData } from '@/server/charts/resolver';
import { ChartSpecSchema } from '@/server/agent/shapes';
import { log } from '@/server/log';
import { jsonError } from '@/lib/api-errors';

export const runtime = 'nodejs';

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });

  const { id: chartId } = await params;

  const idCheck = z.string().uuid().safeParse(chartId);
  if (!idCheck.success) return jsonError(404, 'Not found', { code: 'not_found' });

  let rows;
  try {
    rows = await db
      .select({ chart: charts, goal: goals })
      .from(charts)
      .innerJoin(goals, eq(goals.id, charts.goalId))
      .where(and(eq(charts.id, chartId), eq(goals.userId, session.user.id)))
      .limit(1);
  } catch (err) {
    log.error({ chartId, err }, 'chart row lookup failed');
    return jsonError(500, 'failed to load chart', { code: 'db_error' });
  }

  const row = rows[0];
  if (!row) return jsonError(404, 'Not found', { code: 'not_found' });

  const specParsed = ChartSpecSchema.safeParse(row.chart.spec);
  if (!specParsed.success) {
    log.error({ chartId, err: specParsed.error.flatten() }, 'chart spec failed validation');
    return jsonError(500, 'invalid chart spec', { code: 'invalid_spec' });
  }

  try {
    const points = await resolveChartData(row.chart.goalId, specParsed.data);
    return Response.json({ chartId, name: row.chart.name, spec: specParsed.data, points });
  } catch (err) {
    log.error({ chartId, err }, 'chart resolver threw');
    return jsonError(500, 'failed to resolve chart data', { code: 'resolver_failed' });
  }
}
