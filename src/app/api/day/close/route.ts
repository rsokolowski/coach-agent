import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { auth } from '@/server/auth';
import { getActiveGoal, hasAcceptedCurrentTerms } from '@/server/db/queries';
import { enqueueCloseDay } from '@/server/jobs/enqueue';
import { log } from '@/server/log';
import { jsonError } from '@/lib/api-errors';

export const runtime = 'nodejs';

const bodySchema = z
  .object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD'),
  })
  .strict();

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  const userId = session.user.id;
  if (!(await hasAcceptedCurrentTerms(userId)))
    return jsonError(403, 'Forbidden', { code: 'terms_not_accepted' });

  const json = await req.json().catch(() => null);
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return jsonError(400, 'Invalid body', {
      code: 'invalid_body',
      details: parsed.error.flatten(),
    });
  }

  const active = await getActiveGoal(userId);
  if (!active) return jsonError(409, 'No active goal', { code: 'no_active_goal' });

  try {
    const jobId = await enqueueCloseDay({
      userId,
      goalId: active.id,
      date: parsed.data.date,
    });
    return Response.json({ ok: true, job_id: jobId });
  } catch (err) {
    log.error({ err, userId, date: parsed.data.date }, 'failed to enqueue close_day');
    return jsonError(500, 'failed to enqueue close_day', { code: 'enqueue_failed' });
  }
}
