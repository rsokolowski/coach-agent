'use server';

import { revalidatePath } from 'next/cache';
import { notFound } from 'next/navigation';
import { auth } from '@/server/auth';
import { isAdmin } from '@/server/admin';
import { setKillSwitch } from '@/server/llm/killswitch';
import { log } from '@/server/log';

// Re-check isAdmin inside the action — the page render is not a trust boundary; a non-admin could
// POST the action directly. notFound() mirrors the page's 404 for non-admins.
async function requireAdminEmail(): Promise<string> {
  const session = await auth();
  const email = session?.user?.email;
  if (!isAdmin(email)) notFound();
  return email as string;
}

export async function setLlmKillSwitch(on: boolean): Promise<void> {
  const adminEmail = await requireAdminEmail();
  setKillSwitch(on);
  log.warn({ adminEmail, on }, 'LLM kill switch toggled from admin panel');
  revalidatePath('/admin/system');
}
