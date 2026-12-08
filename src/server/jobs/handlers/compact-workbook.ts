import {
  readGoalWorkbook,
  readUserProfile,
  listLiveWorkbookNotes,
  foldWorkbook,
} from '@/server/db/queries';
import { assertLlmAllowed } from '@/server/llm/budget';
import { runCompaction } from '@/server/agent/workbook/compaction';
import { A_CAP_CHARS } from '@/server/workbook/caps';
import { log } from '@/server/log';

// Fold the goal's live workbook notes into part A and advance the watermark. Non-serialized:
// runs without the per-user exec lock (never blocks chat). Idempotent — a crash leaves the
// watermark unchanged and the notes live, so a later append (or recovery) re-triggers.
export async function runCompactWorkbook(
  job: { id: string; userId: string; goalId: string | null },
  signal?: AbortSignal,
): Promise<void> {
  if (!job.goalId) throw new Error('compact_workbook job missing goalId');
  const goalId = job.goalId;

  const wb = await readGoalWorkbook(goalId);
  const a = wb?.markdown ?? '';
  const oldWatermark = wb?.lastCompactedAt ?? null;
  const notes = await listLiveWorkbookNotes(goalId);

  // Nothing to integrate and A already within cap → no-op. Checked BEFORE the spend gate
  // (spec §6.3 orders no-op first) so a job with no real work never emits a spurious
  // "spend gate blocked" log for an over-budget user.
  if (notes.length === 0 && a.length <= A_CAP_CHARS) return;

  // Spend gate: over budget → skip without writing; notes stay live for next time.
  if (await assertLlmAllowed(job.userId)) {
    log.warn({ jobId: job.id, goalId }, 'spend gate blocked compact_workbook; skipping');
    return;
  }

  // The newest live note we actually read; its EXACT created_at becomes the new watermark
  // (read server-side in foldWorkbook to keep microsecond precision). Passing the id — not a
  // JS Date — is deliberate: a Date round-trip truncates µs→ms, which would leave that note's
  // created_at strictly greater than the watermark and re-fold it every cycle. null = pruning A
  // with no notes → the watermark is left unchanged (we advance past no note we didn't fold).
  const newestNoteId = notes.length > 0 ? notes[notes.length - 1]!.id : null;

  const profile = await readUserProfile(job.userId);
  const newA = await runCompaction({
    userId: job.userId,
    a,
    notes: notes.map((n) => ({ createdAt: n.createdAt, note: n.note })),
    profileData: profile?.data ?? null,
    signal,
  });

  const committed = await foldWorkbook(goalId, newA, newestNoteId, oldWatermark);
  if (!committed) {
    log.info({ jobId: job.id, goalId }, 'compact_workbook: watermark advanced by a concurrent run; skipping write');
  }
}
