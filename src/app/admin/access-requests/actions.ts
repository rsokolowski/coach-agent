'use server';

import { revalidatePath } from 'next/cache';
import { notFound } from 'next/navigation';
import { auth } from '@/server/auth';
import { isAdmin } from '@/server/admin';
import { addEmailToAllowlist } from '@/server/allowlist';
import { getAccessRequest, markAccessRequestReviewed } from '@/server/access-requests/store';

// Re-check isAdmin inside every action — the page render is not a trust boundary; a non-admin
// could POST the action directly. notFound() mirrors the page's 404 for non-admins (the route
// is meant to be invisible). revalidatePath refreshes the list after the mutation.
async function requireAdminEmail(): Promise<string> {
  const session = await auth();
  const email = session?.user?.email;
  if (!isAdmin(email)) notFound();
  return email as string;
}

export async function approveRequest(id: string): Promise<void> {
  const adminEmail = await requireAdminEmail();
  const row = await getAccessRequest(id);
  if (!row || row.status !== 'pending') return;

  await addEmailToAllowlist(row.email);
  await markAccessRequestReviewed({ id, status: 'approved', reviewedBy: adminEmail });
  revalidatePath('/admin/access-requests');
}

export async function rejectRequest(id: string): Promise<void> {
  const adminEmail = await requireAdminEmail();
  await markAccessRequestReviewed({ id, status: 'rejected', reviewedBy: adminEmail });
  revalidatePath('/admin/access-requests');
}
