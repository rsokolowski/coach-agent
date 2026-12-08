import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { auth } from '@/server/auth';
import { upsertPushSubscription } from '@/server/db/queries';
import { jsonError } from '@/lib/api-errors';
import { rateLimit } from '@/server/ratelimit';

export const runtime = 'nodejs';

// Shape of PushSubscription.toJSON() sent by the browser. expirationTime is always
// present (usually null) — accept and ignore it; omitting it from a .strict() schema
// 400s every real subscribe call.
const bodySchema = z
  .object({
    endpoint: z.string().url(),
    expirationTime: z.number().nullable().optional(),
    keys: z.object({ p256dh: z.string().min(1), auth: z.string().min(1) }),
  })
  .strict();

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  if (!rateLimit(`push-subscribe:${session.user.id}`, { limit: 10, windowMs: 60_000 })) {
    return jsonError(429, 'Too Many Requests', { code: 'rate_limited' });
  }

  const json = await req.json().catch(() => null);
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return jsonError(400, 'Invalid body', { code: 'invalid_body', details: parsed.error.flatten() });
  }

  await upsertPushSubscription({
    userId: session.user.id,
    endpoint: parsed.data.endpoint,
    p256dh: parsed.data.keys.p256dh,
    auth: parsed.data.keys.auth,
    userAgent: req.headers.get('user-agent'),
  });
  return Response.json({ ok: true });
}
