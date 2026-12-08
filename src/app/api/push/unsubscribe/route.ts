import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { auth } from '@/server/auth';
import { deletePushSubscriptionByEndpointForUser } from '@/server/db/queries';
import { jsonError } from '@/lib/api-errors';
import { rateLimit } from '@/server/ratelimit';

export const runtime = 'nodejs';

const bodySchema = z.object({ endpoint: z.string().url() }).strict();

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  if (!rateLimit(`push-unsubscribe:${session.user.id}`, { limit: 10, windowMs: 60_000 })) {
    return jsonError(429, 'Too Many Requests', { code: 'rate_limited' });
  }

  const json = await req.json().catch(() => null);
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return jsonError(400, 'Invalid body', { code: 'invalid_body', details: parsed.error.flatten() });
  }

  await deletePushSubscriptionByEndpointForUser({ userId: session.user.id, endpoint: parsed.data.endpoint });
  return Response.json({ ok: true });
}
