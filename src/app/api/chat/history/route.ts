import { auth } from '@/server/auth';
import { findActiveChatTurn, getSelectedGoal, listChatThreadRows } from '@/server/db/queries';
import { jsonError } from '@/lib/api-errors';

export const runtime = 'nodejs';

// A re-sync of the chat thread for a window that has gone stale (a second PWA window / tab that
// loaded history once at mount and never re-fetched it). Called on visibilitychange→visible
// alongside the proactive poller. Read-only: it does NOT mark proactive rows read — the
// coexisting proactive fetch on the same visibility edge owns read-marking; keeping this pure
// avoids two writers on the same rows. listChatThreadRows is shared with the /chat page loader
// so the re-synced thread is byte-identical to a fresh page load.
export async function GET() {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  const userId = session.user.id;

  const selected = await getSelectedGoal(userId);
  const selectedGoalId = selected?.id ?? null;

  const [rows, activeChatTurnId] = await Promise.all([
    listChatThreadRows(userId, selectedGoalId),
    // Resolve the in-flight turn — mirror the page loader so a stale window that re-syncs
    // attaches to the same running chat_turn.
    findActiveChatTurn(userId, selectedGoalId),
  ]);

  return Response.json({
    // Ascending order (oldest first) — the same order the page hands ChatPanel.
    messages: rows.map((r) => ({
      role: r.role,
      content: r.content,
      metadata: r.metadata,
      source: r.source,
      createdAt: r.createdAt.toISOString(),
      ...(r.turnId ? { turnId: r.turnId } : {}),
    })),
    activeTurnId: activeChatTurnId ?? null,
  });
}
