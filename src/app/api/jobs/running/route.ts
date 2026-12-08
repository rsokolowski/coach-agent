import { and, eq, inArray } from 'drizzle-orm';
import { auth } from '@/server/auth';
import { db } from '@/server/db/client';
import { agentJobs } from '@/server/db/schema';
import { jsonError } from '@/lib/api-errors';

export const runtime = 'nodejs';

// Coach jobs only — exercise_research runs constantly in the background and would
// keep the "trainer is working" indicator lit for non-coach work. `chat_turn` is the
// user's in-flight durable chat turn (D2): reporting it lets the composer lock derive
// from authoritative server state (the poll is the backstop that unlocks a stuck stream).
// `comeback_turn` is the background opener (#5): reporting it lights the bottom strip and
// drives the proactive-delivery edge (working→idle → poll) so the opener message is fetched.
const COACH_JOB_TYPES = ['close_day', 'chat_turn', 'comeback_turn'];

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });

  const rows = await db
    .select({
      id: agentJobs.id,
      type: agentJobs.type,
      payload: agentJobs.payload,
      status: agentJobs.status,
    })
    .from(agentJobs)
    .where(
      and(
        eq(agentJobs.userId, session.user.id),
        inArray(agentJobs.status, ['pending', 'running']),
        inArray(agentJobs.type, COACH_JOB_TYPES),
      ),
    )
    .orderBy(agentJobs.createdAt);

  const jobs = rows.map((r) => ({
    id: r.id,
    type: r.type,
    date: (r.payload as { date?: string })?.date ?? null,
    status: r.status,
  }));
  return Response.json({ jobs });
}
