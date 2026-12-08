import { enqueueJob, findActiveCloseDayJob, findActiveCompactionJob } from '@/server/db/queries';

// Convenience wrappers for type-safe enqueueing.

export async function enqueueCloseDay(args: {
  userId: string;
  goalId: string;
  date: string;
}): Promise<string> {
  // Reuse a still-pending close_day for the same day instead of enqueuing a second.
  // close_day is the only coach-voice job, so there's no session_review to supersede.
  const existing = await findActiveCloseDayJob(args.userId, args.goalId, args.date);
  if (existing) return existing;
  return enqueueJob({
    userId: args.userId,
    goalId: args.goalId,
    type: 'close_day',
    payload: { date: args.date },
  });
}

// Enqueue the comeback/resume opener as a BACKGROUND, serialized comeback_turn (spec phase 6).
// No active-job reuse guard here — the reconcile route gates with hasActiveComebackJob before
// calling this. The payload carries the role tag (so the persisted jsonb self-describes the
// turn kind), the resume flag (resume opener vs generic comeback), and the goalId the handler
// scopes its history + unclosed-days check to.
export async function enqueueComebackTurn(args: {
  userId: string;
  goalId: string;
  resume: boolean;
}): Promise<string> {
  return enqueueJob({
    userId: args.userId,
    goalId: args.goalId,
    type: 'comeback_turn',
    payload: { role: 'comeback_opener', resume: args.resume, goalId: args.goalId },
  });
}

// Enqueue a deduped, non-serialized compaction job. Reuses an already-active one for the
// same goal rather than queuing a second (mirrors enqueueCloseDay). Returns the job id, or
// the existing id when deduped.
export async function enqueueCompactWorkbook(args: {
  userId: string;
  goalId: string;
}): Promise<string> {
  const existing = await findActiveCompactionJob(args.goalId);
  if (existing) return existing;
  return enqueueJob({ userId: args.userId, goalId: args.goalId, type: 'compact_workbook', payload: {} });
}

export async function enqueueExerciseResearch(args: {
  userId: string;
  slug: string;
}): Promise<string> {
  return enqueueJob({
    userId: args.userId,
    goalId: null,
    type: 'exercise_research',
    payload: { slug: args.slug },
  });
}
