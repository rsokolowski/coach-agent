import { auth, signOut } from '@/server/auth';
import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { getActiveGoal, getSelectedGoal, listUserGoals, countUnreadProactive, hasAcceptedCurrentTerms } from '@/server/db/queries';
import { BottomNav } from '@/ui/nav/BottomNav';
import { GoalSwitcher } from '@/ui/nav/GoalSwitcher';
import { AccountMenu } from '@/ui/account/AccountMenu';
import { deleteUserAccount } from '@/server/account/delete';
import { switchGoalAction, newGoalAction } from '@/server/goals/actions';

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await auth();
  if (!session?.user?.id) redirect('/login');
  // Terms gate: anyone who hasn't accepted the current terms version is sent to /terms
  // (which lives outside this layout, so it doesn't redirect-loop). Covers every app page.
  if (!(await hasAcceptedCurrentTerms(session.user.id))) redirect('/terms');

  const t = await getTranslations('Header');
  const [active, selected, userGoals] = await Promise.all([
    getActiveGoal(session.user.id),
    getSelectedGoal(session.user.id),
    listUserGoals(session.user.id),
  ]);
  const unread = await countUnreadProactive(session.user.id, active?.id ?? null);

  async function logoutAction() {
    'use server';
    await signOut({ redirectTo: '/' });
  }

  async function deleteAccountAction() {
    'use server';
    const s = await auth();
    if (!s?.user?.id) redirect('/login');
    await deleteUserAccount(s.user.id);
    await signOut({ redirectTo: '/' });
  }

  return (
    <div className="min-h-dvh bg-neutral-950 text-neutral-100 pb-16">
      {/* z-20 keeps the header under ExerciseChatSheet's z-30 backdrop */}
      <header className="sticky top-0 z-20 border-b border-neutral-800 bg-neutral-950/95 backdrop-blur">
        <div className="max-w-2xl mx-auto h-12 px-4 flex items-center justify-between">
          {userGoals.length > 0 || selected ? (
            <GoalSwitcher
              goals={userGoals.map((g) => ({
                id: g.id,
                name: g.name,
                status: g.status,
                completedAt: g.completedAt?.toISOString() ?? null,
                lastActivityAt: g.lastActivityAt.toISOString(),
              }))}
              selected={selected ? { id: selected.id, name: selected.name, status: selected.status } : null}
              switchAction={switchGoalAction}
              newGoalAction={newGoalAction}
            />
          ) : (
            <span className="text-sm font-semibold tracking-tight">{t('appTitle')}</span>
          )}
          <AccountMenu
            user={{ name: session.user.name, email: session.user.email, image: session.user.image }}
            logoutAction={logoutAction}
            deleteAccountAction={deleteAccountAction}
          />
        </div>
      </header>
      <main className="max-w-2xl mx-auto px-4 py-6">
        {children}
      </main>
      <BottomNav unreadProactive={unread} />
    </div>
  );
}
