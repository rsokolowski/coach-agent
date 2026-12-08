import { type agentJobs } from '@/server/db/schema';
import {
  appendJobEvent,
  getActiveGoal,
  listRecentChatMessages,
  listUnclosedDays,
  touchGoalActivity,
  upsertAssistantTurnMessage,
} from '@/server/db/queries';
import { runAgent } from '@/server/agent/loop';
import { toAgentRecentMessage } from '@/server/agent/recent-messages';
import { buildComebackOpenerPrompt, buildResumeOpenerPrompt } from '@/server/jobs/prompts';
import { todayLocalIso } from '@/lib/format';
import type {
  ChatMessageMetadata,
  Citation,
  InlineFrameRef,
  InlineVideoRef,
  StructuredForm,
} from '@/server/agent/types';

type Job = typeof agentJobs.$inferSelect;
type ComebackPayload = { role: 'comeback_opener'; resume?: boolean; goalId: string };

// The comeback/resume opener as a durable, advisory-lock-SERIALIZED, BACKGROUND turn (spec §10
// phase 6). No user message / no user row: the coach speaks first, so we load the FULL recent
// history (no drop-newest) and pass the synthetic opener prompt as userMessage. Serialization
// (isSerializedType → comeback_turn) means this runs AFTER any active chat_turn commits its
// reply, so the history below already contains it and the opener cannot re-answer (the prod
// bug). Delivered as source='proactive' so the existing proactive poller surfaces it (like
// close_day's proactive_chat_message). Re-checks unclosed days at RUN time; writes nothing if
// the banner went stale. Idempotent reply via turn_id-keyed upsert.
export async function runComebackTurn(job: Job, signal?: AbortSignal): Promise<void> {
  const payload = job.payload as ComebackPayload;
  const goalId = payload.goalId;
  const active = await getActiveGoal(job.userId);
  if (!active || active.id !== goalId) return;

  const [unclosed, recentDesc] = await Promise.all([
    listUnclosedDays(goalId, todayLocalIso()),
    listRecentChatMessages(job.userId, goalId, 10),
  ]);
  if (unclosed.length === 0) return;

  const dates = [...new Set(unclosed.map((u) => u.plannedDate))];
  const prompt = payload.resume
    ? buildResumeOpenerPrompt({ goalName: active.name, unclosedDateCount: dates.length, earliestDate: dates[0]! })
    : buildComebackOpenerPrompt({ unclosedDateCount: dates.length, earliestDate: dates[0]! });
  const recentMessages = recentDesc.slice().reverse().map(toAgentRecentMessage);

  let finalText = '';
  let finalForm: StructuredForm | undefined;
  let finalCitations: Citation[] | undefined;
  let finalVideos: InlineVideoRef[] | undefined;
  let finalFrames: InlineFrameRef[] | undefined;
  let finalGoalId: string | null | undefined;

  for await (const event of runAgent({
    userId: job.userId, activeGoalId: goalId, userMessage: prompt, recentMessages,
    invocationContext: 'chat', jobId: job.id, signal,
  })) {
    if (event.type === 'final') {
      finalText = event.text; finalForm = event.form; finalCitations = event.citations;
      finalVideos = event.videos; finalFrames = event.frames; finalGoalId = event.goalId;
      continue;
    }
    if (event.type === 'activity') continue; // liveness pulse, never the durable log
    await appendJobEvent(job.id, job.attempt, event.type, event as unknown as Record<string, unknown>);
  }
  if (!finalText.trim() && !finalForm) return;

  const metadata: ChatMessageMetadata = {
    kind: 'comeback_opener',
    ...(finalForm ? { form: finalForm } : {}),
    ...(finalCitations ? { citations: finalCitations } : {}),
    ...(finalVideos ? { videos: finalVideos } : {}),
    ...(finalFrames ? { frames: finalFrames } : {}),
  };
  await appendJobEvent(job.id, job.attempt, 'final', {
    type: 'final', text: finalText, ...metadata,
    ...(finalGoalId !== undefined ? { goalId: finalGoalId } : {}),
  });
  await upsertAssistantTurnMessage({
    turnId: job.id, userId: job.userId, goalId: finalGoalId ?? goalId,
    content: finalText, metadata, source: 'proactive',
  });
  await touchGoalActivity(goalId);
}
