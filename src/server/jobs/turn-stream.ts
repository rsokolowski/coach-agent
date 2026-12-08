import { eq } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { agentJobs } from '@/server/db/schema';
import { listJobEvents } from '@/server/db/queries';
import { turnMaxMs } from '@/server/jobs/constants';

export const TURN_STREAM_POLL_MS = 1000;
export const TURN_STREAM_HEARTBEAT_MS = 15_000;
// Freshness window for the stream-open activity replay: only re-emit the row's activity pulse
// at connect if it's younger than this, so a reconnect to a long-idle-but-still-running turn
// doesn't flash a stale working card.
export const ACTIVITY_FRESH_MS = 10_000;
// Per-connection streaming budget. MUST stay above turnMaxMs() so a long-running turn isn't cut
// off by a `timeout` frame right before it produces its reply — the client would reconnect, but a
// premature timeout reads as a dead turn. DERIVED as 2x the turn budget so a config change to
// turnMaxMs scales it too (invariant guarded by tests/server/jobs/turn-stream.test.ts).
export function turnStreamTimeoutMs(): number {
  return 2 * turnMaxMs();
}

// Resume cursor: prefer the SSE-standard `Last-Event-ID` request header, fall back to a
// `?sinceId=` query param. Anything unparseable or negative → 0 (replay from start).
export function parseResumeCursor(req: Request): number {
  const header = req.headers.get('last-event-id');
  const fromHeader = header != null ? Number.parseInt(header, 10) : NaN;
  if (Number.isFinite(fromHeader) && fromHeader >= 0) return fromHeader;
  const q = new URL(req.url).searchParams.get('sinceId');
  const fromQuery = q != null ? Number.parseInt(q, 10) : NaN;
  if (Number.isFinite(fromQuery) && fromQuery >= 0) return fromQuery;
  return 0;
}

// An event frame carries a real SSE `id:` line so a reconnecting client resumes from it;
// the JSON repeats id/type/payload for the fetch-based reader.
export function encodeEventFrame(ev: { id: number; type: string; payload: unknown }): string {
  return `id: ${ev.id}\ndata: ${JSON.stringify({ id: ev.id, type: ev.type, payload: ev.payload })}\n\n`;
}

// Control frames (hello/end/timeout/error) carry no id: line — they are not part of the
// resumable event log and must never advance the client's cursor.
export function encodeControlFrame(type: string, payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ type, payload })}\n\n`;
}

// SSE body for a single turn: hello → replay events past `sinceId` → if terminal, end and
// close; otherwise heartbeat + poll for new events/status until terminal, timeout, error, or
// client abort. Mirrors the proven /api/jobs/[id]/stream loop, adding resume (cursor in, id: out).
export function streamTurnEvents(opts: {
  jobId: string;
  initialStatus: string;
  initialAttempt: number;
  sinceId: number;
  signal: AbortSignal;
}): ReadableStream<Uint8Array> {
  const { jobId, initialStatus, initialAttempt, sinceId, signal } = opts;
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let lastId = sinceId;
      // The per-connection timeout budget anchor. A re-claim (attempt bump) re-anchors it so the
      // freshly-started new attempt gets a full streaming window rather than inheriting the old
      // attempt's nearly-elapsed budget and being cut short by a premature `timeout` (§16 Md3).
      let startedAt = Date.now();
      const enqueue = (s: string) => controller.enqueue(encoder.encode(s));

      // Re-read the job at stream open rather than trusting the route's snapshot: a recovery
      // re-claim (B3) can land between the route loading `job` and this stream starting, bumping
      // `attempt` and replacing the events. `hello` MUST carry the CURRENT attempt so a
      // reconnecting client whose tracked baseline is the old attempt sees `hello.attempt >
      // baseline` and resets — otherwise the initial replay (below) would ship the new attempt's
      // events under the stale attempt with no reset frame and stack them on the old render
      // (§16 Md3). Fall back to the route snapshot only if the row is unexpectedly gone.
      const opening = (await db.select().from(agentJobs).where(eq(agentJobs.id, jobId)).limit(1))[0];
      const status = opening?.status ?? initialStatus;
      // The attempt this connection believes it's tailing; bumped (with a `reset` frame) when a
      // later poll sees a higher attempt.
      let attempt = typeof opening?.attempt === 'number' ? opening.attempt : initialAttempt;

      enqueue(encodeControlFrame('hello', { jobId, status, attempt }));
      for (const ev of await listJobEvents(jobId, sinceId)) {
        enqueue(encodeEventFrame(ev));
        lastId = Math.max(lastId, ev.id);
      }
      // The in-flight turn's liveness pulse, re-emitted as a non-resumable control frame (no
      // id: line → never advances the cursor). Compare ISO STRINGS, not epoch millis: a
      // timestamptz round-trip can truncate to µs, and string compare avoids ms-vs-µs oscillation.
      let lastActivityIso =
        opening?.activityAt instanceof Date ? opening.activityAt.toISOString() : null;
      const activityFrame = (phase: unknown, atIso: string) =>
        enqueue(
          encodeControlFrame('activity', {
            phase: typeof phase === 'string' ? phase : 'thinking',
            at: atIso,
          }),
        );
      if (
        lastActivityIso &&
        Date.now() - Date.parse(lastActivityIso) < ACTIVITY_FRESH_MS &&
        status !== 'done' &&
        status !== 'failed'
      ) {
        activityFrame(opening?.activityPhase, lastActivityIso);
      }

      if (status === 'done' || status === 'failed') {
        enqueue(encodeControlFrame('end', { status }));
        controller.close();
        return;
      }

      const hb = setInterval(() => {
        try {
          enqueue(': hb\n\n');
        } catch {
          clearInterval(hb);
        }
      }, TURN_STREAM_HEARTBEAT_MS);

      const timer = setInterval(async () => {
        try {
          // Re-query the job FIRST so an attempt bump rewinds the cursor before we tail events:
          // on a re-claim the prior attempt's events were deleted (B3) and the new attempt's
          // events get fresh higher ids, so replaying from 0 returns ONLY the new attempt's log.
          const fresh = (await db.select().from(agentJobs).where(eq(agentJobs.id, jobId)).limit(1))[0];
          if (fresh && typeof fresh.attempt === 'number' && fresh.attempt > attempt) {
            attempt = fresh.attempt;
            lastId = 0;
            startedAt = Date.now(); // give the new attempt a full streaming budget
            enqueue(encodeControlFrame('reset', { attempt }));
          }
          const freshIso = fresh?.activityAt instanceof Date ? fresh.activityAt.toISOString() : null;
          if (freshIso && freshIso !== lastActivityIso) {
            lastActivityIso = freshIso;
            activityFrame(fresh?.activityPhase, freshIso);
          }
          for (const ev of await listJobEvents(jobId, lastId)) {
            enqueue(encodeEventFrame(ev));
            lastId = Math.max(lastId, ev.id);
          }
          if (fresh && (fresh.status === 'done' || fresh.status === 'failed')) {
            enqueue(encodeControlFrame('end', { status: fresh.status }));
            clearInterval(timer);
            clearInterval(hb);
            controller.close();
            return;
          }
          if (Date.now() - startedAt > turnStreamTimeoutMs()) {
            enqueue(encodeControlFrame('timeout', {}));
            clearInterval(timer);
            clearInterval(hb);
            controller.close();
          }
        } catch (err) {
          clearInterval(timer);
          clearInterval(hb);
          try {
            enqueue(encodeControlFrame('error', { error: err instanceof Error ? err.message : String(err) }));
            controller.close();
          } catch {
            /* already closed */
          }
        }
      }, TURN_STREAM_POLL_MS);

      signal.addEventListener('abort', () => {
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
}
