import { eq } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { goals, chatMessages, userState } from '@/server/db/schema';
import { getActiveGoal, getDraftGoal, getGoalById, getSelectedGoal, setSelectedGoalId } from '@/server/db/queries';

export async function setSelectedGoal(userId: string, goalId: string | null) {
  await setSelectedGoalId(userId, goalId);
}

// Explicit user switch: select an existing (non-draft) goal as the active one. If a draft is
// currently open, abandoning it (delete row + its chat) is part of the switch. One transaction.
export async function switchToGoal(userId: string, goalId: string): Promise<void> {
  const target = await getGoalById(userId, goalId);
  if (!target) throw new Error('goal not found');
  if (target.status === 'draft') throw new Error('cannot switch to a draft');

  const [selected, active] = await Promise.all([getSelectedGoal(userId), getActiveGoal(userId)]);

  await db.transaction(async (tx) => {
    // Abandon an open draft first (no FK on chat_messages.goal_id → delete chat explicitly).
    if (selected && selected.status === 'draft') {
      await tx.delete(chatMessages).where(eq(chatMessages.goalId, selected.id));
      await tx.delete(goals).where(eq(goals.id, selected.id));
    }
    if (active && active.id !== target.id) {
      await tx.update(goals).set({ status: 'paused' }).where(eq(goals.id, active.id));
    }
    await tx
      .update(goals)
      .set({ status: 'active', lastActivityAt: new Date() })
      .where(eq(goals.id, target.id));
    await tx
      .insert(userState)
      .values({ userId, selectedGoalId: target.id, updatedAt: new Date() })
      .onConflictDoUpdate({ target: userState.userId, set: { selectedGoalId: target.id, updatedAt: new Date() } });
  });
}

// Open a fresh new-goal draft and point the user at it. Idempotent: one draft per user
// (also enforced by goals_one_draft_per_user), so an existing draft is reused. Leaves the
// current active goal untouched — the draft only becomes the active goal on create_goal.
export async function startNewGoalDraft(userId: string): Promise<{ goalId: string }> {
  const existing = await getDraftGoal(userId);
  if (existing) {
    await setSelectedGoalId(userId, existing.id);
    return { goalId: existing.id };
  }
  const inserted = await db.insert(goals).values({ userId, name: '', status: 'draft' }).returning({ id: goals.id });
  const goalId = inserted[0]!.id;
  await setSelectedGoalId(userId, goalId);
  return { goalId };
}

// Discard the open draft (if the selected goal is one): delete its chat rows explicitly
// (no FK on chat_messages.goal_id) then the draft row, and repoint user_state back at the
// active goal (or null). No-op when nothing is selected or the selection isn't a draft.
export async function abandonDraft(userId: string): Promise<void> {
  const selected = await getSelectedGoal(userId);
  if (!selected || selected.status !== 'draft') return;
  const active = await getActiveGoal(userId);
  await db.transaction(async (tx) => {
    await tx.delete(chatMessages).where(eq(chatMessages.goalId, selected.id));
    await tx.delete(goals).where(eq(goals.id, selected.id));
    await tx
      .insert(userState)
      .values({ userId, selectedGoalId: active?.id ?? null, updatedAt: new Date() })
      .onConflictDoUpdate({ target: userState.userId, set: { selectedGoalId: active?.id ?? null, updatedAt: new Date() } });
  });
}
