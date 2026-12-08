import { rm } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { users } from '@/server/db/schema';
import { getDataRoot } from '@/server/kb/fs';
import { log } from '@/server/log';

// Permanently delete a user account. A single conditional DELETE on the `user`
// row is atomic and triggers every FK action defined in schema.ts: cascade for
// the user's personal tables (chat, goals + goal-scoped data, profile, photos,
// clips + clip_analysis, jobs, sessions, accounts, feedback, terms) and set-null
// for the de-identified ledger (llm_calls, agent_audit). Then the on-disk KB +
// photo + clip files are removed.
//
// User-initiated, NOT an agent tool, so it deliberately does not write agent_audit.
export async function deleteUserAccount(userId: string): Promise<void> {
  // Defensive: userId is always a session-derived UUID, but it feeds an rm path,
  // so reject anything that could escape `${dataRoot}/users/`.
  if (!userId || userId === '.' || userId === '..' || /[/\\]/.test(userId)) {
    throw new Error(`deleteUserAccount: invalid userId: ${JSON.stringify(userId)}`);
  }

  log.info({ userId }, 'account.delete');

  // Best-effort: delete any still-live cached Gemini files BEFORE the row delete
  // cascades the clips rows away (after which we lose the handles). A failure here
  // is harmless — the files auto-expire ~48h regardless — and must never block the
  // account deletion.
  try {
    const { listClipGeminiHandles } = await import('@/server/clips/store');
    const { deleteGeminiFile } = await import('@/server/clips/files-api');
    for (const h of await listClipGeminiHandles(userId)) {
      await deleteGeminiFile(h.geminiFileName);
    }
  } catch (err) {
    log.warn({ userId, err }, 'account.delete: gemini file cleanup failed');
  }

  await db.delete(users).where(eq(users.id, userId));

  // Best-effort: the row (the source of truth) is already gone; a leftover dir
  // is harmless disk, not a correctness problem. DB-first so we never orphan
  // files for a user whose row failed to delete.
  const dir = path.join(getDataRoot(), 'users', userId);
  try {
    await rm(dir, { recursive: true, force: true });
  } catch (err) {
    log.warn({ userId, err }, 'account.delete: failed to remove user data dir');
  }
}
