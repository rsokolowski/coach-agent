import type { Metadata } from 'next';
import { and, eq } from 'drizzle-orm';
import { redirect } from 'next/navigation';
import { auth } from '@/server/auth';
import { db } from '@/server/db/client';
import { planItems } from '@/server/db/schema';
import { getSelectedGoal } from '@/server/db/queries';
import { todayLocalIso } from '@/lib/format';
import { landingTarget } from '@/ui/landing/landingTarget';
import { Landing } from '@/ui/landing/Landing';

// Marketing metadata for the public root (overrides the layout's app-wide title for `/`).
const TITLE = 'Trener osobisty — trener, który naprawdę Cię zna';
const DESCRIPTION =
  'Osobisty trener, który układa plan pod Twój cel i Twój sprzęt, pamięta każdy trening i prowadzi Cię dzień po dniu.';

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  openGraph: { title: TITLE, description: DESCRIPTION, type: 'website' },
};

export default async function RootPage() {
  const session = await auth();
  if (session?.user?.id) {
    const selected = await getSelectedGoal(session.user.id);
    let todayItemStatus: string | null = null;
    if (selected) {
      const [item] = await db
        .select({ status: planItems.status })
        .from(planItems)
        .where(and(eq(planItems.goalId, selected.id), eq(planItems.plannedDate, todayLocalIso())))
        // At most one row per (goal, date) via plan_items_goal_date_uq; explicit for intent.
        .limit(1);
      todayItemStatus = item?.status ?? null;
    }
    redirect(landingTarget({ hasGoal: !!selected, todayItemStatus }));
  }
  return <Landing />;
}
