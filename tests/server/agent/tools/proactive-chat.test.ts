import { describe, it, expect, vi, beforeEach } from 'vitest';

// A minimal in-memory chat_messages store that models the partial unique index
// chat_messages_proactive_job_uq (source='proactive' AND source_job_id IS NOT NULL).
// onConflictDoNothing on a colliding (proactive, source_job_id) is a no-op — exactly
// the re-run idempotency we assert.
const {
  rows,
  countProactiveForUser,
  listPushSubscriptions,
  touchPushSubscription,
  deletePushSubscriptionByEndpoint,
  vapidConfigured,
  sendPush,
} = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  countProactiveForUser: vi.fn(async () => 0),
  listPushSubscriptions: vi.fn(async (_userId: string) => [] as Array<Record<string, string>>),
  touchPushSubscription: vi.fn(async (_endpoint: string) => {}),
  deletePushSubscriptionByEndpoint: vi.fn(async (_endpoint: string) => {}),
  vapidConfigured: vi.fn(() => true),
  sendPush: vi.fn(async (_t: unknown, _p: unknown): Promise<'ok' | 'gone' | 'error'> => 'ok'),
}));

// Returns true iff a row was actually inserted (false on an ON CONFLICT no-op) — mirrors
// the tool's `.returning()` gate (a real insert returns a row; a conflict returns []).
function insertProactive(v: Record<string, unknown>, conflictDoNothing: boolean): boolean {
  if (
    conflictDoNothing &&
    v.source === 'proactive' &&
    v.sourceJobId != null &&
    rows.some((r) => r.source === 'proactive' && r.sourceJobId === v.sourceJobId)
  ) {
    return false; // ON CONFLICT (source_job_id) WHERE proactive DO NOTHING → 0 rows
  }
  rows.push(v);
  return true;
}

vi.mock('@/server/db/client', () => ({
  db: {
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        // The real tool does `.insert().values().onConflictDoNothing(...).returning(...)`.
        // Model the chain: onConflictDoNothing applies the partial-index dedup and returns
        // a thenable whose `.returning()` resolves to `[{ id }]` on a real insert or `[]` on
        // the no-op conflict (so the tool can gate the push on `inserted.length`).
        const runConflict = () => {
          const id = `row-${rows.length + 1}`;
          const inserted = insertProactive({ ...v, id }, true);
          return inserted ? [{ id }] : [];
        };
        return {
          onConflictDoNothing: () => {
            let result: Array<{ id: string }> | undefined;
            const resolve = () => {
              if (result === undefined) result = runConflict();
              return result;
            };
            return {
              returning: () => Promise.resolve().then(resolve),
              then: (onFulfilled: (val: unknown) => unknown) =>
                Promise.resolve().then(resolve).then(() => onFulfilled(undefined)),
            };
          },
        };
      },
    }),
  },
}));

vi.mock('@/server/db/queries', () => ({
  countProactiveForUser,
  listPushSubscriptions,
  touchPushSubscription,
  deletePushSubscriptionByEndpoint,
}));

vi.mock('@/server/notifications/webpush', () => ({ vapidConfigured, sendPush }));

import { proactiveChatMessageTool } from '@/server/agent/tools/proactive-chat';

const SUB = (endpoint: string) => ({ endpoint, p256dh: 'p', auth: 'a' });

beforeEach(() => {
  rows.length = 0;
  countProactiveForUser.mockReset();
  listPushSubscriptions.mockReset();
  touchPushSubscription.mockReset();
  deletePushSubscriptionByEndpoint.mockReset();
  vapidConfigured.mockReset();
  sendPush.mockReset();
  // E1 defaults: VAPID on, one subscription, sendPush ok. Individual tests override to
  // exercise the gates.
  listPushSubscriptions.mockResolvedValue([SUB('https://push.example/e1')]);
  touchPushSubscription.mockResolvedValue(undefined);
  deletePushSubscriptionByEndpoint.mockResolvedValue(undefined);
  vapidConfigured.mockReturnValue(true);
  sendPush.mockResolvedValue('ok');
  // Default count reflects the live store so re-run scenarios are realistic.
  countProactiveForUser.mockImplementation(async () =>
    rows.filter((r) => r.source === 'proactive').length,
  );
});

describe('proactive_chat_message', () => {
  it('refuses to fire in chat context', async () => {
    await expect(
      proactiveChatMessageTool.execute(
        { content: 'cześć' },
        { userId: 'u1', activeGoalId: 'g1', invocationContext: 'chat' },
      ),
    ).rejects.toThrow(/chat context/);
  });

  it('rejects empty content', async () => {
    await expect(
      proactiveChatMessageTool.execute(
        {},
        { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day' },
      ),
    ).rejects.toThrow();
  });

  it('inserts a proactive chat row in close_day context', async () => {
    await proactiveChatMessageTool.execute(
      { content: 'Twoja sesja wyglądała mocno — w piątek dorzucam 2,5 kg.' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day', jobId: 'job-1' },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      userId: 'u1',
      goalId: 'g1',
      role: 'assistant',
      source: 'proactive',
      sourceJobId: 'job-1',
      content: expect.stringContaining('mocno'),
    });
  });

  it('writes goalId=null when no active goal', async () => {
    await proactiveChatMessageTool.execute(
      { content: 'wiadomość' },
      { userId: 'u1', invocationContext: 'close_day', jobId: 'job-2' },
    );
    expect(rows[0]).toMatchObject({ userId: 'u1', goalId: null, source: 'proactive' });
  });

  it('stamps cta=install_pwa on the FIRST proactive message (zero prior)', async () => {
    countProactiveForUser.mockResolvedValue(0);
    await proactiveChatMessageTool.execute(
      { content: 'Pierwszy zamknięty dzień!' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day', jobId: 'job-3' },
    );
    expect(countProactiveForUser).toHaveBeenCalledWith('u1');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.metadata).toMatchObject({ cta: 'install_pwa' });
  });

  it('counts proactive messages BEFORE inserting (user-scoped, pre-insert)', async () => {
    let countedWhileEmpty = false;
    countProactiveForUser.mockImplementation(async () => {
      countedWhileEmpty = rows.length === 0;
      return 0;
    });
    await proactiveChatMessageTool.execute(
      { content: 'x' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day', jobId: 'job-4' },
    );
    expect(countedWhileEmpty).toBe(true);
  });

  it('does NOT stamp cta when a prior proactive message exists', async () => {
    countProactiveForUser.mockResolvedValue(1);
    await proactiveChatMessageTool.execute(
      { content: 'Drugi dzień zamknięty.' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day', jobId: 'job-5' },
    );
    expect(rows).toHaveLength(1);
    const metadata = rows[0]?.metadata as Record<string, unknown> | undefined;
    expect(metadata?.cta).toBeUndefined();
  });

  // ---- M1: idempotency under close_day re-run (same job id) ----

  it('a second call with the same job id inserts no duplicate row', async () => {
    const ctx = { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day' as const, jobId: 'job-rerun' };
    await proactiveChatMessageTool.execute({ content: 'Podsumowanie dnia.' }, ctx);
    await proactiveChatMessageTool.execute({ content: 'Podsumowanie dnia.' }, ctx);
    const proactive = rows.filter((r) => r.source === 'proactive' && r.sourceJobId === 'job-rerun');
    expect(proactive).toHaveLength(1);
  });

  it('the re-run does NOT add a second install_pwa CTA (no double-fire)', async () => {
    const ctx = { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day' as const, jobId: 'job-cta' };
    // First run: zero prior → CTA stamped on the one row.
    await proactiveChatMessageTool.execute({ content: 'Pierwszy dzień!' }, ctx);
    // Second run (recovery re-run, same job id): the row already exists, so
    // countProactiveForUser now returns 1 → no CTA computed, and the insert no-ops.
    await proactiveChatMessageTool.execute({ content: 'Pierwszy dzień!' }, ctx);
    const ctaRows = rows.filter((r) => {
      const m = r.metadata as Record<string, unknown> | undefined;
      return m?.cta === 'install_pwa';
    });
    expect(ctaRows).toHaveLength(1);
    expect(rows.filter((r) => r.source === 'proactive')).toHaveLength(1);
  });

  it('distinct job ids each insert their own proactive row', async () => {
    await proactiveChatMessageTool.execute(
      { content: 'Dzień 1' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day', jobId: 'jA' },
    );
    await proactiveChatMessageTool.execute(
      { content: 'Dzień 2' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day', jobId: 'jB' },
    );
    expect(rows.filter((r) => r.source === 'proactive')).toHaveLength(2);
  });

  // ---- E1 (§16 Md4): push-on-completion — nudge a closed-app user ----

  it('a real insert fires one push per subscription with a sane payload', async () => {
    listPushSubscriptions.mockResolvedValue([SUB('https://push.example/a'), SUB('https://push.example/b')]);
    await proactiveChatMessageTool.execute(
      { content: 'Twój dzień jest podsumowany — zerknij na plan na jutro.' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day', jobId: 'job-push' },
    );
    expect(sendPush).toHaveBeenCalledTimes(2);
    const [target, payload] = sendPush.mock.calls[0]!;
    expect(target).toMatchObject({ endpoint: 'https://push.example/a', p256dh: 'p', auth: 'a' });
    expect(payload).toMatchObject({
      title: expect.any(String),
      body: expect.any(String),
      url: '/chat',
      tag: expect.stringContaining('job-push'),
    });
    expect((payload as { title: string }).title.length).toBeGreaterThan(0);
    expect((payload as { body: string }).body.length).toBeGreaterThan(0);
  });

  it('a no-op conflict (re-run, same job id) fires NO push', async () => {
    const ctx = { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day' as const, jobId: 'job-rerun-push' };
    await proactiveChatMessageTool.execute({ content: 'Podsumowanie.' }, ctx);
    expect(sendPush).toHaveBeenCalledTimes(1);
    sendPush.mockClear();
    // Recovery re-run: the row already exists → RETURNING [] → no push.
    await proactiveChatMessageTool.execute({ content: 'Podsumowanie.' }, ctx);
    expect(sendPush).not.toHaveBeenCalled();
    expect(rows.filter((r) => r.source === 'proactive' && r.sourceJobId === 'job-rerun-push')).toHaveLength(1);
  });

  it('does NOT push when the user has no subscription', async () => {
    listPushSubscriptions.mockResolvedValue([]);
    await proactiveChatMessageTool.execute(
      { content: 'wiadomość' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day', jobId: 'job-nosub' },
    );
    expect(sendPush).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1); // the proactive message still posted
  });

  it('does NOT push when VAPID is not configured', async () => {
    vapidConfigured.mockReturnValue(false);
    await proactiveChatMessageTool.execute(
      { content: 'wiadomość' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day', jobId: 'job-novapid' },
    );
    expect(sendPush).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
  });

  it('prunes a 410-gone subscription', async () => {
    listPushSubscriptions.mockResolvedValue([SUB('https://push.example/dead')]);
    sendPush.mockResolvedValue('gone');
    await proactiveChatMessageTool.execute(
      { content: 'wiadomość' },
      { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day', jobId: 'job-gone' },
    );
    expect(deletePushSubscriptionByEndpoint).toHaveBeenCalledWith('https://push.example/dead');
  });

  it('swallows a sendPush throw — the proactive insert still succeeds', async () => {
    sendPush.mockRejectedValue(new Error('network down'));
    await expect(
      proactiveChatMessageTool.execute(
        { content: 'wiadomość' },
        { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day', jobId: 'job-throw' },
      ),
    ).resolves.toEqual({ ok: true });
    expect(rows).toHaveLength(1);
  });

  it('swallows a query-layer throw (e.g. listPushSubscriptions) — insert still succeeds', async () => {
    listPushSubscriptions.mockRejectedValue(new Error('db blip'));
    await expect(
      proactiveChatMessageTool.execute(
        { content: 'wiadomość' },
        { userId: 'u1', activeGoalId: 'g1', invocationContext: 'close_day', jobId: 'job-qthrow' },
      ),
    ).resolves.toEqual({ ok: true });
    expect(rows).toHaveLength(1);
  });
});
