'use server';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { requireSession } from '@/server/auth-gate';
import { switchToGoal, startNewGoalDraft } from '@/server/goals/state';

export async function switchGoalAction(goalId: string): Promise<void> {
  const { userId } = await requireSession();
  await switchToGoal(userId, goalId);
  // Invalidate the root layout so the header GoalSwitcher re-renders with the new selected
  // goal; without this the App Router serves the cached layout and the trigger label is stale.
  revalidatePath('/', 'layout');
  // ?resumed=1 lets /today route the unclosed-days banner to the goal-aware resume opener
  // (a resumed goal's many past planned days surface as unclosed).
  redirect('/today?resumed=1');
}

export async function newGoalAction(): Promise<void> {
  const { userId } = await requireSession();
  await startNewGoalDraft(userId);
  // Invalidate the root layout so the header GoalSwitcher reflects the new draft (see above).
  revalidatePath('/', 'layout');
  redirect('/chat');
}
