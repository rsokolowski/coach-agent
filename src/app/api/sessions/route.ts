import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { and, eq, ne } from 'drizzle-orm';
import { auth } from '@/server/auth';
import { db } from '@/server/db/client';
import { planItems } from '@/server/db/schema';
import { ActualPayloadSchema, type ActualPayload } from '@/server/agent/shapes';
import { getActiveGoal, hasAcceptedCurrentTerms } from '@/server/db/queries';
import { enqueueCloseDay } from '@/server/jobs/enqueue';
import { log } from '@/server/log';
import { jsonError } from '@/lib/api-errors';
import { rateLimit } from '@/server/ratelimit';

export const runtime = 'nodejs';

const bodySchema = z.object({
  plan_item_id: z.string().uuid(),
  actual: ActualPayloadSchema,
});

type Loaded =
  | {
      ok: true;
      userId: string;
      activeGoalId: string;
      planItemId: string;
      actual: ActualPayload;
      item: typeof planItems.$inferSelect;
    }
  | { ok: false; resp: Response };

// Shared validation prologue for POST (finalize) and PATCH (draft): auth → parse →
// active goal → load item → ownership. Each handler then applies its own status
// checks and write. Keeps error codes/bodies identical across both.
async function loadOwnedItem(req: NextRequest): Promise<Loaded> {
  const session = await auth();
  if (!session?.user?.id) {
    return { ok: false, resp: jsonError(401, 'Unauthorized', { code: 'unauthorized' }) };
  }
  const userId = session.user.id;
  // High limit on purpose: the Today page autosaves (draft PATCHes) as the user logs.
  if (!rateLimit(`sessions:${userId}`, { limit: 60, windowMs: 60_000 })) {
    return { ok: false, resp: jsonError(429, 'Too Many Requests', { code: 'rate_limited' }) };
  }
  // Parity with /api/day/close: POST here enqueues the same close_day LLM job, so a
  // not-yet-accepted user must not reach it (covers PATCH's data write too).
  if (!(await hasAcceptedCurrentTerms(userId))) {
    return { ok: false, resp: jsonError(403, 'Forbidden', { code: 'terms_not_accepted' }) };
  }

  const json = await req.json().catch(() => null);
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      resp: jsonError(400, 'Invalid body', {
        code: 'invalid_body',
        details: parsed.error.flatten(),
      }),
    };
  }
  const { plan_item_id, actual } = parsed.data;

  const active = await getActiveGoal(userId);
  if (!active) {
    return { ok: false, resp: jsonError(409, 'No active goal', { code: 'no_active_goal' }) };
  }

  const rows = await db.select().from(planItems).where(eq(planItems.id, plan_item_id)).limit(1);
  const item = rows[0];
  if (!item || item.goalId !== active.id) {
    return { ok: false, resp: jsonError(404, 'plan_item not found', { code: 'not_found' }) };
  }

  return {
    ok: true,
    userId,
    activeGoalId: active.id,
    planItemId: plan_item_id,
    actual,
    item,
  };
}

export async function POST(req: NextRequest) {
  const loaded = await loadOwnedItem(req);
  if (!loaded.ok) return loaded.resp;
  const { userId, activeGoalId, planItemId, actual, item } = loaded;

  if (item.status === 'done') {
    return jsonError(409, 'plan_item already logged', { code: 'already_logged' });
  }

  // Atomic guard: only flip a still-not-done item. Two racing POSTs (or a POST
  // racing a finalize) must not both win — the loser sees 0 rows and 409s, so
  // close_day enqueues exactly once.
  const updated = await db
    .update(planItems)
    .set({
      actual,
      status: 'done',
      completedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(and(eq(planItems.id, planItemId), ne(planItems.status, 'done')))
    .returning({ id: planItems.id });
  if (updated.length === 0) {
    return jsonError(409, 'plan_item already logged', { code: 'already_logged' });
  }

  let jobId: string | null = null;
  try {
    // Logging the day's session IS closing the day: close_day reviews the session,
    // reconciles the plan, plans ahead, and sends the one coach message.
    jobId = await enqueueCloseDay({ userId, goalId: activeGoalId, date: item.plannedDate });
  } catch (err) {
    // Logging is sufficient — the session is already persisted.
    log.error({ err, userId, planItemId }, 'failed to enqueue close_day');
  }

  return Response.json({ ok: true, plan_item_id: planItemId, job_id: jobId });
}

// Draft save: persists a partial `actual` while the item stays `planned`.
// Deliberately does NOT set status/completedAt and does NOT enqueue
// close_day — finalization is POST's job.
export async function PATCH(req: NextRequest) {
  const loaded = await loadOwnedItem(req);
  if (!loaded.ok) return loaded.resp;
  const { planItemId, actual, item } = loaded;

  if (item.status !== 'planned') {
    return jsonError(409, 'plan_item already logged', { code: 'already_logged' });
  }

  const updated = await db
    .update(planItems)
    .set({ actual, updatedAt: new Date() })
    .where(and(eq(planItems.id, planItemId), eq(planItems.status, 'planned')))
    .returning({ id: planItems.id });
  if (updated.length === 0) {
    // Lost a race with POST finalization (or a status flip) between the
    // pre-check and the write — never clobber a finalized session's actual.
    return jsonError(409, 'plan_item already logged', { code: 'already_logged' });
  }

  return Response.json({ ok: true, plan_item_id: planItemId });
}
