import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { accessRequests } from '@/server/db/schema';
import { canonicalizeEmail } from '@/server/allowlist';

export type AccessRequestRow = typeof accessRequests.$inferSelect;

// Dedup on the canonicalized email: a still-pending request for the same mailbox just bumps
// created_at (so the author sees the renewed interest at the top) instead of stacking rows.
// An already-decided email may open a fresh pending row — the author re-decides.
export async function createAccessRequest(input: {
  email: string;
  name: string | null;
  source: string;
}): Promise<void> {
  const canonical = canonicalizeEmail(input.email);
  const pending = await db
    .select({ id: accessRequests.id, email: accessRequests.email })
    .from(accessRequests)
    .where(eq(accessRequests.status, 'pending'));

  const dup = pending.find((r) => canonicalizeEmail(r.email) === canonical);
  if (dup) {
    await db
      .update(accessRequests)
      .set({ createdAt: new Date() })
      .where(eq(accessRequests.id, dup.id));
    return;
  }

  await db.insert(accessRequests).values({
    email: input.email,
    name: input.name,
    source: input.source,
  });
}

// Pending first, then newest first within each status group.
export async function listAccessRequests(): Promise<AccessRequestRow[]> {
  return db
    .select()
    .from(accessRequests)
    .orderBy(sql`(${accessRequests.status} = 'pending') desc`, sql`${accessRequests.createdAt} desc`);
}

export async function getAccessRequest(id: string): Promise<AccessRequestRow | null> {
  const [row] = await db.select().from(accessRequests).where(eq(accessRequests.id, id)).limit(1);
  return row ?? null;
}

export async function markAccessRequestReviewed(input: {
  id: string;
  status: 'approved' | 'rejected';
  reviewedBy: string;
}): Promise<void> {
  await db
    .update(accessRequests)
    .set({ status: input.status, reviewedAt: new Date(), reviewedBy: input.reviewedBy })
    .where(and(eq(accessRequests.id, input.id), eq(accessRequests.status, 'pending')));
}
