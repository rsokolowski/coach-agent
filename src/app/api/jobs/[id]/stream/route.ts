import type { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import { auth } from '@/server/auth';
import { db } from '@/server/db/client';
import { agentJobs } from '@/server/db/schema';
import { listJobEvents } from '@/server/db/queries';

export const runtime = 'nodejs';

const POLL_MS = 1000;
const STREAM_TIMEOUT_MS = 5 * 60_000;

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user?.id) return new Response('Unauthorized', { status: 401 });
  const { id: jobId } = await params;

  // Ownership check
  const rows = await db.select().from(agentJobs).where(eq(agentJobs.id, jobId)).limit(1);
  const job = rows[0];
  if (!job || job.userId !== session.user.id) {
    return new Response('Not found', { status: 404 });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let lastId = 0;
      const startedAt = Date.now();

      const send = (type: string, payload: Record<string, unknown>) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type, payload })}\n\n`));
      };

      // Initial state + replay existing events
      send('hello', { jobId, status: job.status });
      const existing = await listJobEvents(jobId, 0);
      for (const ev of existing) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ id: ev.id, type: ev.type, payload: ev.payload })}\n\n`,
          ),
        );
        lastId = Math.max(lastId, ev.id);
      }

      // If already terminal, close immediately.
      if (job.status === 'done' || job.status === 'failed') {
        send('end', { status: job.status });
        controller.close();
        return;
      }

      // Keep the connection warm through slow tool runs (Cloudflare ~100s idle timeout).
      const hb = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(': hb\n\n'));
        } catch {
          clearInterval(hb); // client gone; controller closed or cancelled
        }
      }, 15_000);

      // Otherwise poll for new events + status changes.
      const timer = setInterval(async () => {
        try {
          const next = await listJobEvents(jobId, lastId);
          for (const ev of next) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ id: ev.id, type: ev.type, payload: ev.payload })}\n\n`,
              ),
            );
            lastId = Math.max(lastId, ev.id);
          }

          const fresh = (await db.select().from(agentJobs).where(eq(agentJobs.id, jobId)).limit(1))[0];
          if (fresh && (fresh.status === 'done' || fresh.status === 'failed')) {
            send('end', { status: fresh.status });
            clearInterval(timer);
            clearInterval(hb);
            controller.close();
            return;
          }
          if (Date.now() - startedAt > STREAM_TIMEOUT_MS) {
            send('timeout', {});
            clearInterval(timer);
            clearInterval(hb);
            controller.close();
          }
        } catch (err) {
          clearInterval(timer);
          clearInterval(hb);
          try {
            send('error', { error: err instanceof Error ? err.message : String(err) });
            controller.close();
          } catch {
            /* client disconnected while the tick awaited; controller already closed */
          }
        }
      }, POLL_MS);

      // Close timer on client disconnect.
      req.signal.addEventListener('abort', () => {
        clearInterval(timer);
        clearInterval(hb);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      });
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
