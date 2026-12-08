import { z } from 'zod';
import { auth } from '@/server/auth';
import { muteNotifyPrompt } from '@/server/db/queries';
import { jsonError } from '@/lib/api-errors';
import { rateLimit } from '@/server/ratelimit';

export const runtime = 'nodejs';

// Only the notifications offer has a server-side mute (persisted to user_state). The
// PWA-install offer is muted client-side, so install_pwa is intentionally not a kind here.
const bodySchema = z.object({ kind: z.literal('enable_notifications') }).strict();

export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  if (!rateLimit(`cta-mute:${session.user.id}`, { limit: 30, windowMs: 60_000 })) {
    return jsonError(429, 'Too Many Requests', { code: 'rate_limited' });
  }

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return jsonError(400, 'Invalid body', { code: 'invalid_body', details: parsed.error.flatten() });
  }

  await muteNotifyPrompt(session.user.id, new Date());
  return Response.json({ ok: true });
}
