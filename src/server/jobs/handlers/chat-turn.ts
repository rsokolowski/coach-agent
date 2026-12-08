import { eq } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { planItems, type agentJobs } from '@/server/db/schema';
import {
  appendJobEvent,
  countPlanItems,
  getActiveGoal,
  isNotifyPromptMuted,
  listRecentChatMessages,
  listUnclosedDays,
  touchGoalActivity,
  updateJobActivity,
  upsertAssistantTurnMessage,
  userHasPushSubscription,
} from '@/server/db/queries';
import {
  runAgent,
  TRAINER_BUDGET_MESSAGE,
  TRAINER_GOAL_SAVED_MESSAGE,
  TRAINER_PARTIAL_PLAN_MESSAGE,
} from '@/server/agent/loop';
import { toAgentRecentMessage } from '@/server/agent/recent-messages';
import { buildExerciseContextBlock } from '@/server/agent/exercise-context';
import { PlannedPayloadSchema } from '@/server/agent/shapes';
import { getOwnedPhotos, savePhotoDescription } from '@/server/photos/store';
import { describeNewPhoto } from '@/server/photos/describe';
import { getOwnedClips, clipHasAnalysis } from '@/server/clips/store';
import { watchClip, type ClipOverview } from '@/server/clips/watch';
import { assertLlmAllowed } from '@/server/llm/budget';
import { eyesModelId } from '@/server/llm/gemini';
import { vapidConfigured } from '@/server/notifications/webpush';
import { todayLocalIso } from '@/lib/format';
import { log } from '@/server/log';
import type {
  ChatMessageMetadata,
  Citation,
  InlineFrameRef,
  InlineVideoRef,
  StructuredForm,
} from '@/server/agent/types';

type Job = typeof agentJobs.$inferSelect;

// Defense-in-depth fallback persisted as the assistant reply if a terminal `error` event ever
// escapes the agent loop (it shouldn't — every give-up path yields a graceful `final`). Keeps
// the user from seeing an empty bubble. Polish, since it surfaces as the coach's reply.
const CHAT_ERROR_FALLBACK_MESSAGE =
  'Coś poszło nie tak po mojej stronie i nie dokończyłem odpowiedzi. Spróbuj ponownie ' +
  'za chwilę albo sformułuj prośbę inaczej.';

// The job payload a `chat_turn` carries. C3's ack produces this AND inserts the user
// chat_messages row (turn_id = job.id) before the job runs, so the history/context reads
// below already see the new user message. The ack route (src/app/api/chat/route.ts) does the
// gates (terms, photo ownership, exercise-item ownership); the runner does the agent-execution
// + terminal parts.
//
// CONTRACT C3 MUST HONOR: the ack stamps the user row with EXACTLY this `goalId` (resolving
// /bootstrapping the goal at ack time, never null once a goal exists). The runner trusts that:
// it scopes history + the comeback unclosed-days check to `payload.goalId`, and drops the
// newest row from history assuming it is this turn's user message. route.ts gets both facts
// for free (it inserts the row itself, in the same scope, immediately before reading); the
// runner inherits them from the payload. If the ack scopes the row to a different goal, the
// drop-newest discards a real prior message and the live userMessage is doubled.
type ChatTurnPayload = {
  message: string;
  goalId: string | null;
  photoIds?: string[];
  // A single short exercise clip the user attached. The ack already verified ownership and
  // flipped draft→sent; the runner re-resolves its metadata, watches it before the turn (so
  // the context builder injects the overview marker), and threads it to runAgent.
  clipId?: string;
  exerciseContext?: { planItemId: string; exerciseName: string };
  // Display-only form-answer copy is persisted on the USER row by the ack; the runner
  // doesn't re-read it (the LLM reads `message`). Kept in the type for completeness.
  formAnswers?: unknown;
  // Advisory marker stamped by the ack (design §5: payload role tag). The runner does NOT
  // branch on it — invocationContext:'chat' is set in code below; it's here so the persisted
  // payload self-describes the turn kind (and isn't an undeclared key on the jsonb).
  role?: 'chat';
};

// Run a chat turn (role:'chat') on the durable runner — the only place the chat agent runs.
// Executes the agent + terminal logic against the already-inserted user row (the ack inserted
// it): describe photos → prepend exerciseContext → load history → runAgent (role:chat) →
// append every event to the durable log → compute the post-run cta → upsert the reply keyed
// by turn_id (idempotent under re-run). `signal` is the watchdog's AbortSignal
// (threaded from dispatchJob). Does NOT call markJobDone — dispatchJob does that on return;
// a throw propagates → markJobFailed.
export async function runChatTurn(job: Job, signal?: AbortSignal): Promise<void> {
  const payload = job.payload as ChatTurnPayload;
  const userMessage = payload.message ?? '';
  // The ack stamped the user row (and resolved/bootstrapped the goal); the runner reuses that
  // goal as the start-of-turn goal for context/history and the comeback scope. A mid-turn
  // create_goal updates the end-of-turn goal, reported on `final.goalId` (used for the reply).
  const selectedGoalId = payload.goalId ?? undefined;

  // Resolve photo metadata (mime) for the photos attached to this message. The ack already
  // verified ownership + flipped them to 'sent'; here we only need mime to describe them and
  // to thread {id, mime} into the (text-only) trainer turn.
  const photoIds = payload.photoIds ?? [];
  let photoMeta: { id: string; mime: string }[] = [];
  if (photoIds.length > 0) {
    const owned = await getOwnedPhotos(job.userId, photoIds);
    const byId = new Map(owned.map((p) => [p.id, p]));
    // Preserve client order; drop any id the ownership read didn't return (defensive — the
    // ack already validated, so this is a no-op in the normal path).
    photoMeta = photoIds.flatMap((id) => {
      const p = byId.get(id);
      return p ? [{ id: p.id, mime: p.mime }] : [];
    });
  }

  // Resolve clip metadata for an attached clip (the ack verified ownership + flipped it to
  // 'sent'; here we re-read mime to watch it and thread {id, mime} into the trainer turn).
  // A clip the ownership read doesn't return (deleted out from under us) degrades to no clip.
  const clipId = payload.clipId;
  let clipMeta: { id: string; mime: string } | null = null;
  if (clipId) {
    const [clip] = await getOwnedClips(job.userId, [clipId]);
    if (clip) clipMeta = { id: clip.id, mime: clip.mime };
  }

  // Build the exercise-context block from DB truth, mirroring route.ts. The ack verified the
  // item belongs to the goal; here we read the item to render the bracketed block (or its
  // rename-fallback). A missing/unparseable item degrades to no block, never throws.
  let exerciseContextBlock: string | null = null;
  const exCtx = payload.exerciseContext;
  if (exCtx) {
    const rows = await db
      .select({ id: planItems.id, plannedDate: planItems.plannedDate, planned: planItems.planned })
      .from(planItems)
      .where(eq(planItems.id, exCtx.planItemId))
      .limit(1);
    const item = rows[0];
    const parsed = item ? PlannedPayloadSchema.safeParse(item.planned) : null;
    if (item && parsed?.success) {
      exerciseContextBlock = buildExerciseContextBlock(
        { id: item.id, plannedDate: item.plannedDate, planned: parsed.data },
        exCtx.exerciseName,
      );
    }
  }

  // Load recent history (newest-first → oldest-first). The just-inserted user row is the
  // newest; drop it so it isn't doubled with the live `userMessage` we pass below.
  const recentDesc = await listRecentChatMessages(job.userId, selectedGoalId ?? null, 10);
  const recentAsc = recentDesc.slice().reverse().slice(0, -1);
  const recentMessages = recentAsc.map(toAgentRecentMessage);

  // Shared recent-chat context for both the photo describer and the clip watch (one compute,
  // mirrors route.ts).
  const recentContext = recentAsc
    .map((m) => `${m.role}: ${m.content}`)
    .join('\n')
    .slice(-2000);

  // Decouple image understanding from the trainer: describe each newly-sent photo now and
  // store the description so the (text-only) trainer turn works from text. One cheap describer
  // call per photo; a failure degrades to a placeholder, never blocks the turn. Skip describing
  // entirely when over budget (mirrors route.ts): the describer spends tokens synchronously, and
  // the trainer turn below is gated by runAgent's own entry check, which surfaces the give-up
  // message — so an over-budget turn must not burn describer spend first.
  if (photoMeta.length > 0 && !(await assertLlmAllowed(job.userId))) {
    await Promise.all(
      photoMeta.map(async (p) => {
        try {
          const desc = await describeNewPhoto({
            userId: job.userId,
            photo: { id: p.id, mime: p.mime },
            userMessage,
            recentContext,
          });
          if (desc) {
            await savePhotoDescription(job.userId, p.id, { ...desc, describerModel: eyesModelId() });
          }
        } catch (err) {
          log.error({ err, userId: job.userId, photoId: p.id }, 'describeNewPhoto failed');
        }
      }),
    );
  }

  // Count unclosed days BEFORE the turn so we can detect a comeback that gets fully reconciled
  // in THIS reply (the agent writes day_summaries, clearing them). Scoped to the goal the
  // thread targets. Skipped when there's no goal (onboarding) or VAPID is unconfigured — the
  // notify cta can never be stamped there, so 0 cheap-paths the after-query and cta block.
  const todayIso = todayLocalIso();
  const unclosedBefore =
    selectedGoalId && vapidConfigured()
      ? (await listUnclosedDays(selectedGoalId, todayIso)).length
      : 0;

  // Count plan items BEFORE the turn so we can detect the goal's FIRST plan (0 -> >0 across
  // this turn) and hand the user off to /today with the plan_ready CTA. Captured pre-run so a
  // mid-turn add_plan_item is what flips the count. Mirrors route.ts.
  const planCountBefore = selectedGoalId ? await countPlanItems(selectedGoalId) : 0;

  let finalText = '';
  let finalForm: StructuredForm | undefined;
  let finalCitations: Citation[] | undefined;
  let finalVideos: InlineVideoRef[] | undefined;
  let finalFrames: InlineFrameRef[] | undefined;
  let finalGoalId: string | null | undefined;
  let errored = false;
  // Whether a plan mutation (and separately, create_goal) landed this turn, tracked from the
  // tool_result stream. The watchdog can kill the turn without a `final`, and a plan-items
  // row-count delta cannot see set_plan_day UPDATES of existing days (it's an upsert) — the
  // event stream is the same signal the loop's own give-up terminals key on.
  let planWriteLanded = false;
  let goalCreated = false;

  // Pre-watch budget gate (mirrors route.ts). The clip watch spends tokens synchronously
  // before the trainer turn, so a turn that's already over budget must skip BOTH the watch and
  // the run and surface the coach-voice give-up message as the reply. Only matters for a clip
  // turn (a text/photo turn is gated inside runAgent). overBudget short-circuits the run below.
  let overBudget = false;
  if (clipMeta && (await assertLlmAllowed(job.userId))) {
    finalText = TRAINER_BUDGET_MESSAGE;
    overBudget = true;
  }

  // Watch the clip synchronously before the turn so the context builder injects the overview
  // marker the trainer reasons from. A `watch_clip` chip keeps the wait from being dead air on
  // the live stream; a watch failure degrades gracefully (clipOverview stays null), never crashes.
  let clipOverview: ClipOverview | null = null;
  if (clipMeta && !overBudget) {
    await appendJobEvent(job.id, job.attempt, 'tool_use', {
      type: 'tool_use',
      toolUseId: 'clip-watch',
      name: 'watch_clip',
      input: {},
    });
    try {
      clipOverview = await watchClip({
        userId: job.userId,
        clipId: clipMeta.id,
        mime: clipMeta.mime,
        userMessage,
        recentContext,
      });
    } catch (err) {
      log.error({ err, userId: job.userId, clipId: clipMeta.id }, 'watchClip failed');
    }
  }

  // Run the turn. The loop emits only tool_use/tool_result/final/error (reply-at-final,
  // §16 Md2 — no delta events). Every event is appended to the durable log under the job's
  // attempt (B3-guarded), except the `final`, which is held back here and re-appended below
  // ENRICHED with the post-run cta, so the resumable stream shows the reply + card live.
  // Skipped entirely when over budget — finalText already carries the give-up message.
  if (!overBudget) {
    for await (const event of runAgent({
      userId: job.userId,
      activeGoalId: selectedGoalId,
      userMessage: exerciseContextBlock ? `${exerciseContextBlock}\n\n${userMessage}` : userMessage,
      recentMessages,
      photos: photoMeta,
      clip: clipMeta ?? undefined,
      invocationContext: 'chat',
      jobId: job.id,
      signal,
    })) {
      if (event.type === 'activity') {
        // Best-effort in-place pulse — never the durable log, never fails the turn.
        await updateJobActivity(job.id, event.phase).catch((err) =>
          log.warn({ err, jobId: job.id }, 'chat turn: activity update failed'),
        );
        continue;
      }
      if (event.type === 'final') {
        finalText = event.text;
        finalForm = event.form;
        finalCitations = event.citations;
        finalVideos = event.videos;
        finalFrames = event.frames;
        finalGoalId = event.goalId;
        continue; // held back; re-appended enriched below
      }
      if (event.type === 'error' && !finalText) {
        // Defense in depth: the loop's give-up paths all yield a graceful `final`, so an `error`
        // terminal should never reach here. If one does, don't write an empty bubble — fall back
        // to a generic Polish apology and mark errored (suppresses the comeback cta). Mirrors
        // route.ts. The raw `error` event is still appended to the durable log below.
        finalText = CHAT_ERROR_FALLBACK_MESSAGE;
        errored = true;
      }
      if (
        event.type === 'tool_result' &&
        !(event.result != null && typeof event.result === 'object' && 'error' in event.result)
      ) {
        if (event.name === 'set_plan_day' || event.name === 'delete_plan_item') planWriteLanded = true;
        if (event.name === 'create_goal') goalCreated = true;
      }
      await appendJobEvent(job.id, job.attempt, event.type, event as unknown as Record<string, unknown>);
    }
  }

  // No real reply this turn → don't persist a blank assistant bubble (the prod incident). The
  // TURN_MAX_MS watchdog aborts the loop, which either returns with NO `final` (the top-of-
  // iteration abort) OR — because the OpenAI/OpenRouter SDK SWALLOWS a mid-stream abort and ends
  // the stream cleanly (node_modules/openai/core/streaming.js) — yields a terminal `final` with
  // EMPTY partial text. A `sawFinal` flag would miss that second case, so we gate on CONTENT: no
  // text AND no form (the comeback-turn idiom; the form guard keeps a legit form-only reply,
  // whose text can be empty, from being clobbered). The runner has marked the job failed, and
  // findActiveChatTurn re-attaches only live turns, so a failed turn shows no retry affordance on
  // reload — fall back to the same graceful Polish apology the `error`-event path uses, and mark
  // errored so the clip-analysis nudge below AND the comeback/plan CTAs are all suppressed.
  // `overBudget` already set a give-up reply without running the loop, so it's excluded.
  //
  // Partial-progress refinement (the O2/O1 empty-args incidents): the aborted turn may have
  // landed real work before the watchdog killed it — the DB writes are committed, only the
  // reply is missing. Pick the most truthful copy from the event-stream tracking above: point
  // at the saved plan (and let plan_ready through below) > point at the saved goal > the bare
  // apology. Mirrors the loop's own give-up-terminal tiering.
  if (!finalText.trim() && !finalForm && !overBudget) {
    finalText = planWriteLanded
      ? TRAINER_PARTIAL_PLAN_MESSAGE
      : goalCreated
        ? TRAINER_GOAL_SAVED_MESSAGE
        : CHAT_ERROR_FALLBACK_MESSAGE;
    errored = true;
  }

  // v1 safety net (mirrors route.ts): the overview marked the clip analyzable yet NO
  // clip_analysis row was written this turn → re-prompt the trainer ONCE to call analyze_clip.
  // A legitimately declined bad-angle clip (analyzable=false) is left alone. One retry, then
  // proceed with whatever resulted — the weaker trainer model isn't a reliable follower.
  if (clipMeta && clipOverview?.analyzable && !errored && !(await clipHasAnalysis(clipMeta.id))) {
    const nudge =
      `[System: Nie przeanalizowałeś jeszcze nagrania (id ${clipMeta.id}). Wywołaj teraz ` +
      `analyze_clip z kontekstem (cel, staż, na co zwrócić uwagę), a potem odpowiedz, ` +
      `wplatając kluczowe klatki jako [etykieta](#frame:<photo_id>).]`;
    for await (const event of runAgent({
      userId: job.userId,
      activeGoalId: selectedGoalId,
      userMessage: nudge,
      recentMessages: [...recentMessages, { role: 'user', content: finalText, createdAt: new Date() }],
      clip: clipMeta,
      invocationContext: 'chat',
      jobId: job.id,
      signal,
    })) {
      if (event.type === 'final') {
        // Only ADOPT the nudge's reply if it actually produced one. A degenerate nudge (the
        // weaker trainer calls analyze_clip but never re-answers, ending on an empty terminal
        // final) must NOT clobber the first loop's good reply with '' — that would persist a
        // blank bubble and lose the real answer. An empty nudge final is dropped; the first
        // reply stands. (The content fallback above already covered the no-first-reply case.)
        if (event.text.trim() || event.form) {
          finalText = event.text;
          finalForm = event.form;
          finalCitations = event.citations;
          finalVideos = event.videos;
          finalFrames = event.frames;
          finalGoalId = event.goalId;
        }
        continue;
      }
      if (event.type === 'activity') continue; // liveness pulse, never the durable log
      await appendJobEvent(job.id, job.attempt, event.type, event as unknown as Record<string, unknown>);
    }
  }

  // A comeback fully reconciled this turn (unclosed went >0 → 0) is exactly the moment to
  // offer reminders. Gate on facts the server knows; the client card does device-capability
  // gating. Cheap-paths the common no-unclosed case to a single listUnclosedDays call.
  // `!overBudget` short-circuits the give-up path (no turn ran → nothing reconciled), mirroring
  // route.ts's early return so the give-up reply skips the redundant after-query.
  let cta: 'enable_notifications' | 'plan_ready' | undefined;
  if (unclosedBefore > 0 && selectedGoalId && !errored && !overBudget) {
    const unclosedAfter = (await listUnclosedDays(selectedGoalId, todayIso)).length;
    if (
      unclosedAfter === 0 &&
      vapidConfigured() &&
      !(await userHasPushSubscription(job.userId)) &&
      !(await isNotifyPromptMuted(job.userId))
    ) {
      cta = 'enable_notifications';
    }
  }

  // First plan ever for this goal (0 -> >0 across the turn): hand the user off to /today.
  // Doesn't override a notifications CTA (mutually exclusive in practice: plan_ready is
  // onboarding, enable_notifications is a comeback reconcile). Mirrors route.ts — except the
  // partial-plan errored case (chat-turn only; route.ts has no watchdog), where the plan
  // genuinely exists and the partial-progress reply should carry the /today handoff too.
  if (!cta && (!errored || planWriteLanded) && !overBudget) {
    // The aborted-onboarding edge can land a first plan before ANY goal id reached this
    // handler (the ack ran pre-goal, the final never arrived; create_goal establishes the
    // selected draft in place, so this only happens when the turn started with no goal at
    // all) — resolve the goal created mid-turn so the handoff still fires.
    const planGoalId =
      finalGoalId ??
      selectedGoalId ??
      (planWriteLanded ? (await getActiveGoal(job.userId))?.id : undefined);
    if (planGoalId && planCountBefore === 0 && (await countPlanItems(planGoalId)) > 0) {
      cta = 'plan_ready';
    }
  }

  // Single source for the metadata the assistant reply carries — spread into BOTH the appended
  // final event and the persisted row so a new field can't reach reload but miss the live
  // stream. Mirrors the shape chat_messages.metadata (ChatMessageMetadata) stores.
  const finalMetadata: ChatMessageMetadata = {
    ...(finalForm ? { form: finalForm } : {}),
    ...(finalCitations ? { citations: finalCitations } : {}),
    ...(finalVideos ? { videos: finalVideos } : {}),
    ...(finalFrames ? { frames: finalFrames } : {}),
    ...(cta ? { cta } : {}),
  };

  // Append the enriched terminal `final` to the durable log so the resumable stream shows the
  // reply + cta live (mirrors how route.ts re-emits an enriched final over SSE).
  await appendJobEvent(job.id, job.attempt, 'final', {
    type: 'final',
    text: finalText,
    ...finalMetadata,
    ...(finalGoalId !== undefined ? { goalId: finalGoalId } : {}),
  });

  // The loop may have called create_goal mid-turn (onboarding), which makes a goal active and
  // adopts prior NULL chat messages into it. Stamp the reply with the end-of-turn goal so it
  // isn't stranded on the stale start-of-turn null. Written via the turn_id-keyed upsert
  // (idempotent under re-run — a re-claim cleared events (B3) and re-upserts the same row).
  const assistantGoalId = finalGoalId ?? selectedGoalId ?? null;
  await upsertAssistantTurnMessage({
    turnId: job.id,
    userId: job.userId,
    goalId: assistantGoalId,
    content: finalText,
    metadata: finalMetadata,
  });
  if (selectedGoalId) await touchGoalActivity(selectedGoalId);
}
