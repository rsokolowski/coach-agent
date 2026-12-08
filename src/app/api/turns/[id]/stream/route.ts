import type { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import { auth } from '@/server/auth';
import { db } from '@/server/db/client';
import { agentJobs } from '@/server/db/schema';
import { parseResumeCursor, streamTurnEvents } from '@/server/jobs/turn-stream';

export const runtime = 'nodejs';

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user?.id) return new Response('Unauthorized', { status: 401 });
  const { id: turnId } = await params;

  const rows = await db.select().from(agentJobs).where(eq(agentJobs.id, turnId)).limit(1);
  const job = rows[0];
  if (!job || job.userId !== session.user.id) return new Response('Not found', { status: 404 });

  const stream = streamTurnEvents({
    jobId: turnId,
    initialStatus: job.status,
    initialAttempt: job.attempt,
    sinceId: parseResumeCursor(req),
    signal: req.signal,
  });
  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
