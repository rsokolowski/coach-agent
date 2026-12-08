import { auth } from '@/server/auth';
import {
  getActiveGoal,
  hasAcceptedCurrentTerms,
  hasActiveComebackJob,
  listRecentChatMessages,
  listUnclosedDays,
} from '@/server/db/queries';
import { enqueueComebackTurn } from '@/server/jobs/enqueue';
import { notifyTurnEnqueued } from '@/server/jobs/notify';
import { todayLocalIso } from '@/lib/format';

export const runtime = 'nodejs';

// Server-initiated "coach speaks first" turn. Optional `{ resume?: boolean }` body
// selects the goal-aware resume opener (user explicitly switched back to a long-paused
// goal) over the generic comeback opener; the body may be absent (default resume=false),
// keeping the plain ?reconcile=1 path unchanged. Re-validates server-side that unclosed
// days exist (the deep-link and the body flag are untrusted).
//
// Synchronous gates, then enqueue a BACKGROUND, advisory-lock-serialized `comeback_turn`
// (spec phase 6). The opener runs AFTER any active chat_turn commits its reply, so its
// history already contains it and it cannot re-answer (the prod duplicate-opener bug).
// Returns { turnId } / { skipped: true }; the opener is delivered via the proactive poller
// (the runner writes source='proactive').
export async function POST(req: Request) {
  const session = await auth();
  if (!session?.user?.id) return new Response('Unauthorized', { status: 401 });
  const userId = session.user.id;
  if (!(await hasAcceptedCurrentTerms(userId)))
    return new Response('Forbidden', { status: 403 });

  // Body is optional (existing callers POST none). Parse defensively; any malformed or
  // missing body falls back to the comeback opener.
  const resume = await req
    .json()
    .then((b: unknown) => (b as { resume?: unknown } | null)?.resume === true)
    .catch(() => false);

  // Synchronous gates (no active goal / stale banner / don't-stack-a-2nd-opener) plus the
  // hasActiveComebackJob fork guard (no DB unique index — it serializes via the advisory
  // lock, so duplicate-suppression is this explicit ack check).
  const active = await getActiveGoal(userId);
  if (!active) return Response.json({ skipped: true }, { status: 200 });
  const [unclosed, rows, comebackActive] = await Promise.all([
    listUnclosedDays(active.id, todayLocalIso()),
    listRecentChatMessages(userId, active.id),
    hasActiveComebackJob(userId),
  ]);
  if (unclosed.length === 0 || comebackActive) return Response.json({ skipped: true }, { status: 200 });
  // Preserve the don't-stack-a-second-opener guard (listRecentChatMessages is newest-first):
  // the first message that's either a user message or a comeback_opener decides it. An opener
  // with no user reply after it (intervening proactive/non-opener messages skipped) is still
  // pending → skip.
  for (const m of rows) {
    if (m.role === 'user') break;
    if ((m.metadata as { kind?: string } | null)?.kind === 'comeback_opener')
      return Response.json({ skipped: true }, { status: 200 });
  }
  const turnId = await enqueueComebackTurn({ userId, goalId: active.id, resume });
  void notifyTurnEnqueued();
  return Response.json({ turnId }, { status: 200 });
}
