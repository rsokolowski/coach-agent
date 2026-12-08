import { NextRequest } from 'next/server';
import { z } from 'zod';
import { auth } from '@/server/auth';
import { TRAINER_BUDGET_MESSAGE } from '@/server/agent/loop';
import { db } from '@/server/db/client';
import { planItems } from '@/server/db/schema';
import {
  ChatTurnForkConflictError,
  enqueueChatTurnWithUserMessage,
  findRecentChatTurnByRequestId,
  getSelectedGoal,
  hasAcceptedCurrentTerms,
  hasActiveCloseDayJob,
} from '@/server/db/queries';
import { notifyTurnEnqueued } from '@/server/jobs/notify';
import { startNewGoalDraft } from '@/server/goals/state';
import { eq } from 'drizzle-orm';
import { log } from '@/server/log';
import { buildExerciseContextBlock } from '@/server/agent/exercise-context';
import { PlannedPayloadSchema } from '@/server/agent/shapes';
import { getOwnedPhotos, markPhotosSent } from '@/server/photos/store';
import { MAX_PHOTOS_PER_MESSAGE } from '@/server/photos/validate';
import { getOwnedClips, markClipSent } from '@/server/clips/store';
import { assertLlmAllowed } from '@/server/llm/budget';
import { rateLimit } from '@/server/ratelimit';

export const runtime = 'nodejs';

const answerValue = z.union([z.string().max(4000), z.number(), z.boolean(), z.null()]);

const bodySchema = z
  .object({
    message: z.string().max(8000),
    // Idempotency key (§16 m7): a client-generated uuid, stable across a lost-ack retry of
    // the SAME logical send (regenerated on a new compose). The ack re-attaches a retry to
    // the user's own in-flight turn by it instead of 409ing. uuid() also bounds the length.
    // Optional — absent = no dedup (a client that omits it simply forgoes lost-ack re-attach).
    requestId: z.string().uuid().optional(),
    photoIds: z
      .array(z.string().uuid())
      .max(MAX_PHOTOS_PER_MESSAGE)
      .refine((ids) => new Set(ids).size === ids.length, 'duplicate photoIds')
      .optional(),
    // Display-only copy of submitted form answers; the LLM reads `message`.
    // Values are bounded — this lands verbatim in chat_messages.metadata.
    formAnswers: z
      .array(
        z.object({
          key: z.string().max(200),
          label: z.string().max(2000),
          value: z.union([answerValue, z.array(answerValue).max(50)]),
          note: z.string().max(2000).optional(),
        }),
      )
      .max(50)
      .optional(),
    // A single short exercise clip the user attached. One per message.
    clipId: z.string().uuid().optional(),
    // Reference to a plan-item exercise the user is asking about from /today.
    // Server verifies ownership + existence and builds the context block from DB truth.
    exerciseContext: z
      .object({
        planItemId: z.string().uuid(),
        exerciseName: z.string().min(1).max(300),
      })
      .optional(),
  })
  // A photo or a clip alone is a valid message; text alone obviously too.
  .refine(
    (b) => b.message.trim().length > 0 || (b.photoIds?.length ?? 0) > 0 || !!b.clipId,
  )
  // Mutual exclusion (hardening §14): a message carries photos OR a clip, never both.
  // The client enforces this too, but the server is the trust boundary.
  .refine((b) => !((b.photoIds?.length ?? 0) > 0 && !!b.clipId));

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return new Response('Unauthorized', { status: 401 });
  const userId = session.user.id;
  if (!rateLimit(`chat:${userId}`, { limit: 20, windowMs: 60_000 }))
    return new Response('Too Many Requests', { status: 429 });
  // Defense-in-depth: the /terms gate lives in the (app) layout, so a not-yet-accepted
  // user can't reach the chat UI — but block direct POSTs from spending LLM budget too.
  if (!(await hasAcceptedCurrentTerms(userId)))
    return new Response('Forbidden', { status: 403 });

  const json = await req.json().catch(() => null);
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) return new Response('Bad request', { status: 400 });
  const userMessage = parsed.data.message;
  const formAnswers = parsed.data.formAnswers;

  // The plan-item SELECT filters by id only, so it doesn't depend on the selected goal —
  // fetch both in parallel. Ownership (item.goalId === selectedGoalId) is checked after.
  const exCtx = parsed.data.exerciseContext;
  const [initialSelected, exItem] = await Promise.all([
    getSelectedGoal(userId),
    exCtx
      ? db
          .select({
            id: planItems.id,
            goalId: planItems.goalId,
            plannedDate: planItems.plannedDate,
            planned: planItems.planned,
          })
          .from(planItems)
          .where(eq(planItems.id, exCtx.planItemId))
          .limit(1)
          .then((rows) => rows[0])
      : Promise.resolve(undefined),
  ]);
  let selected = initialSelected;
  if (!selected) {
    // Brand-new user (no active goal, no draft). Bootstrap a draft so onboarding chat
    // attaches to a real goal id — never NULL. With this, the IS NULL chat-read branch is
    // effectively dead for persisted messages; create_goal later promotes the draft.
    await startNewGoalDraft(userId);
    selected = await getSelectedGoal(userId);
  }
  const selectedGoalId = selected?.id;

  // Verify the exercise reference against the DB before anything is persisted:
  // the item must belong to the selected goal. Ownership is a hard 400; a missing named
  // exercise is NOT — the builder returns a fallback block so the conversation survives
  // a mid-conversation rename.
  let exerciseContextBlock: string | null = null;
  if (exCtx) {
    if (!selectedGoalId) return new Response('Bad request', { status: 400 });
    if (!exItem || exItem.goalId !== selectedGoalId) return new Response('Bad request', { status: 400 });
    const parsedPlanned = PlannedPayloadSchema.safeParse(exItem.planned);
    if (!parsedPlanned.success) return new Response('Bad request', { status: 400 });
    exerciseContextBlock = buildExerciseContextBlock(
      { id: exItem.id, plannedDate: exItem.plannedDate, planned: parsedPlanned.data },
      exCtx.exerciseName,
    );
  }

  // Verify photo ownership before anything is persisted. Order of photoIds is preserved.
  const photoIds = parsed.data.photoIds ?? [];
  let photoMeta: { id: string; mime: string; width: number; height: number }[] = [];
  if (photoIds.length > 0) {
    const owned = await getOwnedPhotos(userId, photoIds);
    if (owned.length !== photoIds.length) return new Response('Bad request', { status: 400 });
    const byId = new Map(owned.map((p) => [p.id, p]));
    photoMeta = photoIds.map((id) => {
      const p = byId.get(id)!;
      return { id: p.id, mime: p.mime, width: p.width, height: p.height };
    });
  }

  // Verify clip ownership before anything is persisted, then flip draft → sent. Mirrors the
  // photo block: a not-owned clip is a hard 400; a failed status flip is a logged
  // inconsistency (benign orphaned 'sent'), never a reason to 500.
  const clipId = parsed.data.clipId;
  let clipMeta: { id: string; mime: string; durationSec: number | null } | null = null;
  if (clipId) {
    const [clip] = await getOwnedClips(userId, [clipId]);
    if (!clip) return new Response('Bad request', { status: 400 });
    clipMeta = { id: clip.id, mime: clip.mime, durationSec: clip.durationSec };
    try {
      await markClipSent(userId, clipId);
    } catch (err) {
      log.error({ err, userId, clipId }, 'markClipSent failed');
    }
  }

  const userMetadata: Record<string, unknown> = {};
  if (formAnswers && formAnswers.length > 0) userMetadata.formAnswers = formAnswers;
  if (photoMeta.length > 0) userMetadata.photos = photoMeta;
  if (clipMeta) userMetadata.clip = clipMeta;
  if (exCtx && exerciseContextBlock) {
    userMetadata.exerciseContext = {
      planItemId: exCtx.planItemId,
      exerciseName: exCtx.exerciseName,
    };
  }

  return ackChatTurn({
    userId,
    selectedGoalId,
    userMessage,
    photoIds,
    clipId: clipMeta?.id,
    formAnswers,
    exCtx,
    userMetadata,
    requestId: parsed.data.requestId,
  });
}

// The ack: gates → one atomic enqueue → return { turnId }. Runs AFTER the POST handler's
// shared pre-agent work (auth/terms/validation/goal/photo/exercise). It does NOT run the agent
// or describe photos — that is the runner's job (chat-turn.ts); the ack stays fast. Gate
// ordering matters: budget (cheapest reject, 200 with coach copy) → active close_day (409 busy)
// → the tx (where a concurrent 2nd chat fails the unique index → 409 busy). Nothing is committed
// on any reject, so the client (Stage D) can re-surface the user's typed text.
async function ackChatTurn(args: {
  userId: string;
  selectedGoalId: string | undefined;
  userMessage: string;
  photoIds: string[];
  // The clip id, already ownership-checked and flipped draft→sent by the caller (mirrors
  // photoIds). The runner re-resolves its metadata, watches it, and threads it to runAgent.
  clipId: string | undefined;
  formAnswers: NonNullable<z.infer<typeof bodySchema>['formAnswers']> | undefined;
  exCtx: z.infer<typeof bodySchema>['exerciseContext'] | undefined;
  userMetadata: Record<string, unknown>;
  requestId: string | undefined;
}): Promise<Response> {
  const { userId, selectedGoalId, userMessage, photoIds, clipId, formAnswers, exCtx, userMetadata, requestId } =
    args;

  // Idempotency re-attach (§16 m7): a lost ack → the client retries with the SAME requestId.
  // If a recent turn carrying it exists — active OR already terminal (done/failed) — re-attach
  // (return its turnId) instead of letting the unique index 409 the user's OWN in-flight turn, or
  // (once it finished) forking a duplicate turn + a second LLM-billed run. The client re-streams
  // it via the turn-stream SSE, which replays a terminal job's persisted events + final reply.
  // Checked BEFORE the budget gate so a retry that lands just after the trainer tipped over budget
  // still re-attaches to the already-committed turn rather than getting a spurious budget give-up.
  // A different/absent requestId never matches → today's behavior (a genuinely-different 2nd send
  // still 409s).
  if (requestId) {
    const existingTurnId = await findRecentChatTurnByRequestId(userId, requestId);
    if (existingTurnId) return Response.json({ turnId: existingTurnId }, { status: 200 });
  }

  // Gate (a) — budget/kill switch. Cheapest reject and the only one that returns a coach-voice
  // message (200, not an error), so the client renders it as a reply. Uses the same merged spend
  // gate as the loop (kill switch + global + per-user cap). Nothing committed.
  if (await assertLlmAllowed(userId)) {
    return Response.json({ rejected: 'budget', message: TRAINER_BUDGET_MESSAGE }, { status: 200 });
  }

  // Gate (b) — busy: an active close_day. Composing a chat is mutually exclusive with an
  // in-flight close_day (design Z §6.1); reject before any write. Nothing committed.
  if (await hasActiveCloseDayJob(userId)) {
    return Response.json({ rejected: 'busy' }, { status: 409 });
  }

  // Flip photos to 'sent' BEFORE the message that references them is persisted. If a later
  // step fails, the worst case is a benign orphaned 'sent' photo; the other order risks a
  // referenced photo staying 'draft' and getting reaped. A failure is logged, not fatal.
  if (photoIds.length > 0) {
    try {
      await markPhotosSent(userId, photoIds);
    } catch (err) {
      log.error({ err, userId, photoIds }, 'markPhotosSent failed');
    }
  }

  // The job payload the runner reads. goalId here is the start-of-turn selected goal — the
  // SAME id stamped on the user row below (CONTRACT C3, chat-turn.ts): the runner scopes
  // history + the comeback check to payload.goalId and drops the newest (this) row.
  const payload: Record<string, unknown> = {
    role: 'chat',
    message: userMessage,
    goalId: selectedGoalId ?? null,
  };
  // Persist the idempotency key in the payload so a lost-ack retry's findRecentChatTurnByRequestId
  // lookup above can re-attach to THIS turn (§16 m7). Absent when the client sent no requestId.
  if (requestId) payload.requestId = requestId;
  if (photoIds.length > 0) payload.photoIds = photoIds;
  if (clipId) payload.clipId = clipId;
  if (formAnswers && formAnswers.length > 0) payload.formAnswers = formAnswers;
  if (exCtx) payload.exerciseContext = { planItemId: exCtx.planItemId, exerciseName: exCtx.exerciseName };

  // One transaction: insert the chat_turn job (the unique index makes a concurrent 2nd chat
  // fail here → 409 busy) + the user row (turn_id = job id, goalId = selectedGoalId) +
  // touchGoalActivity. Either everything commits or nothing does.
  let turnId: string;
  try {
    turnId = await enqueueChatTurnWithUserMessage({
      userId,
      goalId: selectedGoalId ?? null,
      payload,
      userContent: userMessage,
      userMetadata: Object.keys(userMetadata).length > 0 ? userMetadata : null,
    });
  } catch (err) {
    if (err instanceof ChatTurnForkConflictError) {
      return Response.json({ rejected: 'busy' }, { status: 409 });
    }
    throw err;
  }

  // C4: wake the runner via LISTEN/NOTIFY so it claims this pending chat_turn in ~ms instead
  // of waiting up to the 2s poll. Fired AFTER the tx commits (the runner must see the
  // committed job). Best-effort and fire-and-forget — notifyTurnEnqueued swallows its own
  // errors, and the 2s poll is the floor if the notify is dropped, so we DON'T await it: the
  // ack returns without a round-trip on the pg_notify, which could otherwise add pool-checkout
  // latency to this interactive hot path under DB load. The notify is enqueued synchronously
  // (pool.query is invoked before this returns) so it can't be dropped by the response closing.
  void notifyTurnEnqueued();

  return Response.json({ turnId }, { status: 200 });
}
