import { redirect } from 'next/navigation';
import { auth } from '@/server/auth';
import { getActiveGoal, getSelectedGoal, readUserProfile } from '@/server/db/queries';

export async function requireSession() {
  const session = await auth();
  if (!session?.user?.id) redirect('/login');
  return { userId: session.user.id, session };
}

// Auth-checks AND ensures onboarding completed (profile populated + active goal exists).
// Use from every gated server component except /chat.
export async function requireOnboarded(): Promise<{
  userId: string;
  activeGoalId: string;
  selectedGoalId: string;
  email: string | null;
}> {
  const { userId, session } = await requireSession();
  const [profile, active] = await Promise.all([readUserProfile(userId), getActiveGoal(userId)]);
  const profileEmpty = !profile?.data || Object.keys(profile.data as object).length === 0;
  if (profileEmpty || !active) {
    redirect('/chat');
  }
  // active exists here; selected may differ only while a draft is open (selected = draft).
  const selected = await getSelectedGoal(userId);
  return {
    userId,
    activeGoalId: active.id,
    selectedGoalId: selected?.id ?? active.id,
    email: session.user?.email ?? null,
  };
}
