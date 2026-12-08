import { redirect } from 'next/navigation';
import { auth } from '@/server/auth';
import {
  findActiveChatTurn,
  getSelectedGoal,
  isNotifyPromptMuted,
  listChatThreadRows,
  markProactiveRead,
} from '@/server/db/queries';
import { getVapidPublicKey } from '@/server/notifications/webpush';
import { ChatPanel } from '@/ui/chat/ChatPanel';
import { chatItemsFromRows } from '@/ui/chat/historyItems';

export const dynamic = 'force-dynamic';

export default async function ChatPage({
  searchParams,
}: {
  searchParams: Promise<{ prefill?: string }>;
}) {
  const sp = await searchParams;
  const prefill = typeof sp?.prefill === 'string' ? sp.prefill : undefined;
  const session = await auth();
  if (!session?.user?.id) redirect('/login');

  const selected = await getSelectedGoal(session.user.id);
  const selectedGoalId = selected?.id;
  // Marking read here updates the DB, but the unread badge lives in the shared
  // AppLayout, which Next does NOT re-render on client navigation to /chat. Pass
  // the cleared-something signal so ChatPanel can router.refresh() the layout.
  const clearedUnread = (await markProactiveRead(session.user.id, selectedGoalId ?? null)) > 0;

  // The history read, the mute-flag read, and the in-flight-turn lookup are independent — run them
  // concurrently so neither the mute flag (FIX: durable "Nie przypominaj") nor the reopen
  // rehydration lookup (#3) adds a serial DB round-trip to page load. A muted message still carries
  // cta='enable_notifications' in its metadata, so the CtaCard needs this flag to self-suppress on
  // reload. The in-flight-turn lookup is goal-scoped to the SAME goal as the history read so a
  // re-attached turn's user message is actually present in `initial`.
  const [rows, notifyMuted, activeChatTurnId] = await Promise.all([
    // Shared with GET /api/chat/history (the visibility re-sync) so both render the same thread.
    listChatThreadRows(session.user.id, selectedGoalId ?? null),
    isNotifyPromptMuted(session.user.id),
    // On reopen the user's own chat_turn may still be running server-side; resolve it so ChatPanel
    // re-attaches the resumable stream + shows the in-bubble working card instead of a bare,
    // lost-looking user message (#3, the "looked lost" fix). chat_turn ONLY — background turns
    // surface via the running-jobs strip.
    findActiveChatTurn(session.user.id, selectedGoalId ?? null),
  ]);

  const initial = chatItemsFromRows(rows);

  return (
    <ChatPanel
      initial={initial}
      initialPrefill={prefill}
      hasActiveGoal={Boolean(selectedGoalId)}
      clearedUnread={clearedUnread}
      vapidPublicKey={getVapidPublicKey() ?? ''}
      notifyMuted={notifyMuted}
      initialActiveTurnId={activeChatTurnId ?? undefined}
    />
  );
}
