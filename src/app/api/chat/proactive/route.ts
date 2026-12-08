import type { NextRequest } from 'next/server';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import { auth } from '@/server/auth';
import { db } from '@/server/db/client';
import { chatMessages } from '@/server/db/schema';
import { getSelectedGoal, markProactiveRead } from '@/server/db/queries';
import { jsonError } from '@/lib/api-errors';

export const runtime = 'nodejs';

// The open chat panel polls this after a coach job finishes so proactive messages
// appear without a reload. Marks them read — the user is looking at the chat.
export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  const userId = session.user.id;

  const afterRaw = req.nextUrl.searchParams.get('after');
  const after = afterRaw ? new Date(afterRaw) : null;
  if (!after || Number.isNaN(after.getTime())) {
    return jsonError(400, 'after must be an ISO timestamp', { code: 'invalid_after' });
  }

  // Scope to the SELECTED goal (what the user is viewing in the chat thread), NOT the
  // active goal: chat/page.tsx reads + marks-read against the selected goal, so the poller
  // must match. Otherwise, while viewing a draft, the active goal's proactive message would
  // leak into the draft's thread and get consumed against the active goal's only delivery.
  const selected = await getSelectedGoal(userId);
  const goalCond = selected
    ? eq(chatMessages.goalId, selected.id)
    : isNull(chatMessages.goalId);

  const rows = await db
    .select({
      id: chatMessages.id,
      content: chatMessages.content,
      createdAt: chatMessages.createdAt,
      metadata: chatMessages.metadata,
      // A proactive row authored by a durable turn (close_day onto the unified turn) carries
      // its turn_id; surface it so the client can reconcile against an in-flight turn (D2).
      turnId: chatMessages.turnId,
    })
    .from(chatMessages)
    .where(
      and(
        eq(chatMessages.userId, userId),
        eq(chatMessages.source, 'proactive'),
        // isNull(readAt) makes re-polls idempotent: the client cursor is
        // millisecond-truncated while created_at keeps microseconds, so gt(after)
        // alone would re-return (and re-append) the last delivered message.
        isNull(chatMessages.readAt),
        gt(chatMessages.createdAt, after),
        goalCond,
      ),
    )
    .orderBy(asc(chatMessages.createdAt));

  // Mark exactly the rows we return read, by id — NOT by the newest one's created_at:
  // node-postgres truncates timestamptz µs→ms on read, so a Date bound would never match
  // the newest delivered row's stored µs created_at and it would re-deliver forever (see
  // markProactiveRead). A proactive message inserted between the SELECT above and this UPDATE
  // simply isn't in `ids`, so it stays unread for the next poll — the intended behavior.
  if (rows.length > 0) {
    await markProactiveRead(userId, selected?.id ?? null, rows.map((r) => r.id));
  }

  return Response.json({
    messages: rows.map((r) => {
      // Project the row's metadata to exactly the keys the client consumes live (ChatPanel's
      // fetchNewProactive reads cta/form/citations/videos), mirroring the history-reload path.
      // Shipping the whole jsonb would leak internal fields (formAnswers, exerciseContext, …)
      // the client never reads. `frames` is a known-excluded key: comeback-turn openers
      // (jobs/handlers/comeback-turn.ts) stamp frames into proactive metadata, but the live
      // client has never rendered them (they appear on reload via the history path) — if live
      // frame rendering is ever added, extend this projection in the same change. Omit each
      // absent key, and omit `metadata` entirely when empty so plain messages stay lean.
      const md = r.metadata;
      const metadata = md && {
        ...(md.cta ? { cta: md.cta } : {}),
        ...(md.form ? { form: md.form } : {}),
        ...(md.citations ? { citations: md.citations } : {}),
        ...(md.videos ? { videos: md.videos } : {}),
      };
      return {
        content: r.content,
        createdAt: r.createdAt.toISOString(),
        ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
        ...(r.turnId ? { turnId: r.turnId } : {}),
      };
    }),
  });
}
