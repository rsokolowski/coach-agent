import { Type, type Schema } from '@google/genai';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/server/db/client';
import { chatMessages } from '@/server/db/schema';
import {
  countProactiveForUser,
  deletePushSubscriptionByEndpoint,
  listPushSubscriptions,
  touchPushSubscription,
} from '@/server/db/queries';
import { sendPush, vapidConfigured } from '@/server/notifications/webpush';
import { log } from '@/server/log';
import messages from '../../../../messages/pl.json';
import type { ChatMessageMetadata, ToolDef } from '@/server/agent/types';

export const ProactiveChatInput = z.object({ content: z.string().min(1) }).strict();

const parameters: Schema = {
  type: Type.OBJECT,
  properties: {
    content: {
      type: Type.STRING,
      description:
        'The message body (Polish markdown). Keep it short and high-signal — these messages should be exceptional, not chatty.',
    },
  },
  required: ['content'],
};

export const proactiveChatMessageTool: ToolDef = {
  name: 'proactive_chat_message',
  description:
    "Surface a noteworthy observation to the user as a proactive chat message. ONLY use from the close_day background job. For chat-context responses, just reply normally — don't call this. Each call should be reserved for things the user actually needs to see (a plan change, a concerning trend, an important question). High-signal only.",
  parameters,
  async execute(input, ctx) {
    if (ctx.invocationContext === 'chat') {
      throw new Error(
        'proactive_chat_message can only be called from the close_day background job. In chat context, respond to the user directly.',
      );
    }
    const { content } = ProactiveChatInput.parse(input);
    // The user's first proactive message is the close of their first training day — the
    // committed moment to offer PWA install. Stamp the CTA on that one message only; the
    // client decides whether to render it (mobile + not-yet-installed). Count BEFORE the
    // insert so this new row isn't counted as a prior one.
    //
    // Idempotency under close_day re-run (§16 M1): a recovered/re-claimed close_day replays
    // the whole prompt, so it re-invokes this tool. Keying the row on ctx.jobId (stable
    // across re-claims) + an onConflictDoNothing on chat_messages_proactive_job_uq makes the
    // re-insert a no-op → no duplicate message. The CTA read is also safe under re-run: on
    // the second pass the first row already exists, so countProactiveForUser returns ≥1, no
    // CTA is computed, and the insert no-ops — no second row to attach a stray CTA to.
    const priorProactive = await countProactiveForUser(ctx.userId);
    const metadata: ChatMessageMetadata | undefined =
      priorProactive === 0 ? { cta: 'install_pwa' } : undefined;
    const inserted = await db
      .insert(chatMessages)
      .values({
        userId: ctx.userId,
        goalId: ctx.activeGoalId ?? null,
        role: 'assistant',
        source: 'proactive',
        sourceJobId: ctx.jobId ?? null,
        content,
        ...(metadata ? { metadata } : {}),
      })
      // The conflict target's WHERE must MATCH the partial index predicate
      // (chat_messages_proactive_job_uq) so Postgres can infer it; otherwise it errors
      // with "no unique constraint matching the ON CONFLICT specification".
      .onConflictDoNothing({
        target: chatMessages.sourceJobId,
        where: sql`${chatMessages.source} = 'proactive' and ${chatMessages.sourceJobId} is not null`,
      })
      // RETURNING gates the push (E1 / §16 Md4): a real insert yields a row; a recovered
      // re-run's ON CONFLICT no-op yields []. We push ONLY on the actual insert so a
      // re-claimed close_day can't re-nudge a closed-app user.
      .returning({ id: chatMessages.id });

    if (inserted.length > 0) {
      // Best-effort web push so a closed-app user gets nudged about the new proactive
      // message. Mirrors the missed-report sweep's gating + per-subscription loop
      // (notifications/sweep.ts). ALL failures are swallowed — a push miss must never fail
      // the proactive insert or the turn.
      await sendProactivePush(ctx.userId, ctx.jobId ?? null).catch((err) => {
        log.warn({ err, userId: ctx.userId, jobId: ctx.jobId }, 'proactive push failed (swallowed)');
      });
    }
    return { ok: true };
  },
};

// Fire a best-effort web push for a freshly-inserted proactive message. Gated like the
// missed-report nag sweep (notifications/sweep.ts): VAPID configured + the user has ≥1 push
// subscription. We deliberately do NOT gate on notify_prompt_muted_at — that flag only means
// "the user dismissed the in-chat enable-notifications OFFER" (it's stamped on the CTA only for
// UNsubscribed users), not "the user disabled push delivery". A subscribed user gets nags from
// sweep.ts regardless of that flag, so a close_day proactive push must behave the same.
// Per-subscription send mirrors sweep.ts: 'gone' prunes the dead subscription, 'ok' touches
// last-used.
async function sendProactivePush(userId: string, jobId: string | null): Promise<void> {
  if (!vapidConfigured()) return;

  const subs = await listPushSubscriptions(userId);
  if (subs.length === 0) return;

  const payload = {
    title: messages.Notifications.proactivePushTitle,
    body: messages.Notifications.proactivePushBody,
    url: '/chat',
    // Stable per turn so a device collapses duplicate notifications; keyed on the job id
    // (the proactive row's source_job_id).
    tag: `proactive:${jobId ?? 'unknown'}`,
  };
  for (const sub of subs) {
    try {
      const res = await sendPush(
        { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
        payload,
      );
      if (res === 'ok') await touchPushSubscription(sub.endpoint);
      else if (res === 'gone') await deletePushSubscriptionByEndpoint(sub.endpoint);
    } catch (err) {
      log.warn({ err, endpoint: sub.endpoint }, 'proactive sendPush failed (swallowed)');
    }
  }
}
