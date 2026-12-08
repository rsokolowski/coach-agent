import { NextRequest, NextResponse } from 'next/server';
import { eq, and } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { goals, goalProfile, goalWorkbook, userProfile } from '@/server/db/schema';
import { setSelectedGoalId } from '@/server/db/queries';
import { auth } from '@/server/auth';
import { getConfig } from '@/server/config';

export const runtime = 'nodejs';

// Dev-only deterministic seeder so e2e can build multi-goal state WITHOUT driving the
// mock agent (a freshly added gemini-mock branch can be served stale by `next dev`).
export async function POST(req: NextRequest) {
  if (!getConfig().auth.devLogin) return new NextResponse('Disabled', { status: 404 });
  const session = await auth();
  if (!session?.user?.id) return new NextResponse('Unauthorized', { status: 401 });
  const userId = session.user.id;

  const body = (await req.json().catch(() => ({}))) as {
    name?: string;
    status?: 'active' | 'paused' | 'draft';
    completed?: boolean;
    statement?: string;
    target?: string;
    workbookMarkdown?: string;
    lastActivityDaysAgo?: number;
    profileNotes?: string;
  };
  const name = body.name ?? 'Cel testowy';
  const status = body.status ?? 'active';
  const daysAgo = body.lastActivityDaysAgo ?? 0;
  const lastActivityAt = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000);

  // Demote any existing active goal first so the one-active partial unique index holds.
  if (status === 'active') {
    await db.update(goals).set({ status: 'paused' }).where(and(eq(goals.userId, userId), eq(goals.status, 'active')));
  }

  const inserted = await db
    .insert(goals)
    .values({
      userId,
      name,
      status,
      lastActivityAt,
      completedAt: body.completed ? new Date() : null,
    })
    .returning({ id: goals.id });
  const goalId = inserted[0]!.id;

  await db.insert(goalProfile).values({
    goalId,
    data: { statement: body.statement ?? name, ...(body.target != null ? { target: body.target } : {}) },
  });
  await db.insert(goalWorkbook).values({ goalId, markdown: body.workbookMarkdown ?? '' });

  if (body.profileNotes) {
    await db
      .insert(userProfile)
      .values({ userId, data: { notes: body.profileNotes }, updatedAt: new Date() })
      .onConflictDoUpdate({ target: userProfile.userId, set: { data: { notes: body.profileNotes }, updatedAt: new Date() } });
  }

  if (status === 'active' || status === 'draft') {
    await setSelectedGoalId(userId, goalId);
  }

  return NextResponse.json({ ok: true, goalId });
}
