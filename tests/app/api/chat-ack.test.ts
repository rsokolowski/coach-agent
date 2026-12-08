import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The ack inserts atomically via enqueueChatTurnWithUserMessage and never touches `db`
// directly for the user row, but the shared pre-agent work still reads getSelectedGoal etc.
// Mock the db client minimally.
vi.mock('@/server/db/client', () => ({
  db: {
    insert: () => ({ values: async () => {} }),
    select: () => ({
      from: () => ({
        where: () => ({ orderBy: () => ({ limit: async () => [] }), limit: async () => [] }),
      }),
    }),
  },
}));
vi.mock('@/server/auth', () => ({ auth: vi.fn() }));

const { ForkConflict } = vi.hoisted(() => {
  // A standalone class mirroring ChatTurnForkConflictError so the mock can throw an instance
  // the route's `instanceof` check recognises (the route imports the real class from queries,
  // which this same mock provides — so the identity matches).
  class ForkConflict extends Error {
    constructor() {
      super('fork');
      this.name = 'ChatTurnForkConflictError';
    }
  }
  return { ForkConflict };
});

vi.mock('@/server/db/queries', () => ({
  getSelectedGoal: vi.fn(),
  hasAcceptedCurrentTerms: vi.fn().mockResolvedValue(true),
  touchGoalActivity: vi.fn().mockResolvedValue(undefined),
  hasActiveCloseDayJob: vi.fn().mockResolvedValue(false),
  enqueueChatTurnWithUserMessage: vi.fn(),
  // §16 m7: the idempotency re-attach lookup. Default null (no active turn for that key).
  findRecentChatTurnByRequestId: vi.fn().mockResolvedValue(null),
  ChatTurnForkConflictError: ForkConflict,
  // Inert on the ack path, but imported at module load.
  isNotifyPromptMuted: vi.fn(),
  listUnclosedDays: vi.fn(),
  userHasPushSubscription: vi.fn(),
}));
vi.mock('@/server/llm/budget', () => ({ assertLlmAllowed: vi.fn().mockResolvedValue(null) }));
vi.mock('@/server/goals/state', () => ({
  startNewGoalDraft: vi.fn().mockResolvedValue({ goalId: 'g-draft' }),
}));
vi.mock('@/server/photos/store', () => ({
  getOwnedPhotos: vi.fn(),
  markPhotosSent: vi.fn().mockResolvedValue(undefined),
  savePhotoDescription: vi.fn().mockResolvedValue(true),
}));
vi.mock('@/server/photos/describe', () => ({ describeNewPhoto: vi.fn().mockResolvedValue(null) }));
vi.mock('@/server/clips/store', () => ({
  getOwnedClips: vi.fn(),
  markClipSent: vi.fn().mockResolvedValue(undefined),
  clipHasAnalysis: vi.fn().mockResolvedValue(false),
}));
vi.mock('@/server/agent/loop', () => ({
  runAgent: vi.fn(),
  TRAINER_BUDGET_MESSAGE: 'BUDGET_MSG',
}));
// C4: the ack fires notifyTurnEnqueued() after the enqueue tx commits, so the runner claims
// the pending chat_turn in ~ms instead of waiting for the poll.
vi.mock('@/server/jobs/notify', () => ({ notifyTurnEnqueued: vi.fn().mockResolvedValue(undefined) }));

import type { NextRequest } from 'next/server';
import { auth } from '@/server/auth';
import {
  getSelectedGoal,
  hasActiveCloseDayJob,
  enqueueChatTurnWithUserMessage,
  findRecentChatTurnByRequestId,
} from '@/server/db/queries';
import { assertLlmAllowed } from '@/server/llm/budget';
import { markPhotosSent, getOwnedPhotos } from '@/server/photos/store';
import { getOwnedClips, markClipSent } from '@/server/clips/store';
import { startNewGoalDraft } from '@/server/goals/state';
import { runAgent } from '@/server/agent/loop';
import { notifyTurnEnqueued } from '@/server/jobs/notify';
import { __setConfigForTests } from '@/server/config';
import { testConfig } from '../../helpers/config';
import { POST } from '@/app/api/chat/route';
import { __resetRateLimit } from '@/server/ratelimit';

const PID = '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b';

function chatRequest(body: unknown): NextRequest {
  return new Request('http://test/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

beforeEach(() => {
  vi.mocked(auth).mockReset().mockResolvedValue({ user: { id: 'u1' } } as never);
  vi.mocked(getSelectedGoal).mockReset().mockResolvedValue({ id: 'g1' } as never);
  vi.mocked(hasActiveCloseDayJob).mockReset().mockResolvedValue(false);
  vi.mocked(enqueueChatTurnWithUserMessage).mockReset().mockResolvedValue('job-1');
  vi.mocked(findRecentChatTurnByRequestId).mockReset().mockResolvedValue(null);
  vi.mocked(assertLlmAllowed).mockReset().mockResolvedValue(null);
  vi.mocked(markPhotosSent).mockClear();
  vi.mocked(getOwnedPhotos).mockReset();
  vi.mocked(getOwnedClips).mockReset();
  vi.mocked(markClipSent).mockClear().mockResolvedValue(undefined);
  vi.mocked(startNewGoalDraft).mockClear().mockResolvedValue({ goalId: 'g-draft' } as never);
  vi.mocked(runAgent).mockReset();
  vi.mocked(notifyTurnEnqueued).mockClear().mockResolvedValue(undefined);
  __resetRateLimit();
  __setConfigForTests(testConfig());
});

afterEach(() => {
  __setConfigForTests(null);
});

describe('POST /api/chat ack path', () => {
  it('normal: enqueues one chat_turn turn + user row, returns { turnId }, does not run the agent', async () => {
    const resp = await POST(chatRequest({ message: 'cześć trenerze' }));
    expect(resp.status).toBe(200);
    const body = await resp.json();
    expect(body).toEqual({ turnId: 'job-1' });

    expect(enqueueChatTurnWithUserMessage).toHaveBeenCalledTimes(1);
    const arg = vi.mocked(enqueueChatTurnWithUserMessage).mock.calls[0]![0];
    expect(arg.userId).toBe('u1');
    expect(arg.goalId).toBe('g1');
    expect(arg.userContent).toBe('cześć trenerze');
    // Payload carries role:'chat' and the start-of-turn goalId (CONTRACT C3 — same id as goalId).
    expect(arg.payload).toMatchObject({ role: 'chat', message: 'cześć trenerze', goalId: 'g1' });

    // The agent is NOT run in the ack — that's the runner's job.
    expect(runAgent).not.toHaveBeenCalled();

    // C4: the runner is woken via LISTEN/NOTIFY right after the enqueue commits.
    expect(notifyTurnEnqueued).toHaveBeenCalledTimes(1);
  });

  it('gate (a) budget: over budget → 200 rejected:budget, nothing enqueued', async () => {
    vi.mocked(assertLlmAllowed).mockResolvedValue('user');
    const resp = await POST(chatRequest({ message: 'cześć' }));
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ rejected: 'budget', message: 'BUDGET_MSG' });
    expect(enqueueChatTurnWithUserMessage).not.toHaveBeenCalled();
    expect(markPhotosSent).not.toHaveBeenCalled();
  });

  it('gate (b) busy: active close_day → 409 rejected:busy, nothing enqueued', async () => {
    vi.mocked(hasActiveCloseDayJob).mockResolvedValue(true);
    const resp = await POST(chatRequest({ message: 'cześć' }));
    expect(resp.status).toBe(409);
    expect(await resp.json()).toEqual({ rejected: 'busy' });
    expect(enqueueChatTurnWithUserMessage).not.toHaveBeenCalled();
    // No enqueue → no NOTIFY (the runner has nothing to wake for).
    expect(notifyTurnEnqueued).not.toHaveBeenCalled();
  });

  it('concurrent 2nd chat: unique-violation from the tx → 409 rejected:busy, nothing committed', async () => {
    vi.mocked(enqueueChatTurnWithUserMessage).mockRejectedValue(new ForkConflict());
    const resp = await POST(chatRequest({ message: 'druga wiadomość' }));
    expect(resp.status).toBe(409);
    expect(await resp.json()).toEqual({ rejected: 'busy' });
    // The tx rolled back (nothing committed) → no NOTIFY.
    expect(notifyTurnEnqueued).not.toHaveBeenCalled();
  });

  it('photos: marks photos sent and threads photoIds into the payload', async () => {
    vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
      { id: PID, mime: 'image/jpeg', width: 100, height: 60 } as never,
    ]);
    const resp = await POST(chatRequest({ message: 'mój sprzęt', photoIds: [PID] }));
    expect(resp.status).toBe(200);
    expect(markPhotosSent).toHaveBeenCalledWith('u1', [PID]);
    const arg = vi.mocked(enqueueChatTurnWithUserMessage).mock.calls[0]![0];
    expect(arg.payload).toMatchObject({ photoIds: [PID] });
    // The user row metadata carries the photo refs (rides on the user row, not the reply).
    expect(arg.userMetadata).toEqual({
      photos: [{ id: PID, mime: 'image/jpeg', width: 100, height: 60 }],
    });
  });

  it('a non-fork error from the tx propagates (not swallowed as busy)', async () => {
    vi.mocked(enqueueChatTurnWithUserMessage).mockRejectedValue(new Error('db down'));
    await expect(POST(chatRequest({ message: 'cześć' }))).rejects.toThrow('db down');
  });

  describe('idempotency key (§16 m7) — lost-ack re-attach', () => {
    const REQ = '11111111-2222-4333-8444-555555555555';

    it('threads requestId into the payload so a retry can re-attach', async () => {
      const resp = await POST(chatRequest({ message: 'cześć', requestId: REQ }));
      expect(resp.status).toBe(200);
      expect(await resp.json()).toEqual({ turnId: 'job-1' });
      const arg = vi.mocked(enqueueChatTurnWithUserMessage).mock.calls[0]![0];
      expect(arg.payload).toMatchObject({ requestId: REQ });
    });

    it('same-requestId retry while a turn is active → re-attach (same turnId, no enqueue, no 409)', async () => {
      // The original ack committed turn 'turn-orig'; the lookup finds it for this retry.
      vi.mocked(findRecentChatTurnByRequestId).mockResolvedValue('turn-orig');
      const resp = await POST(chatRequest({ message: 'cześć', requestId: REQ }));
      expect(resp.status).toBe(200);
      expect(await resp.json()).toEqual({ turnId: 'turn-orig' });
      // Re-attach, not a second turn: no new enqueue, no NOTIFY, no busy.
      expect(enqueueChatTurnWithUserMessage).not.toHaveBeenCalled();
      expect(notifyTurnEnqueued).not.toHaveBeenCalled();
      expect(findRecentChatTurnByRequestId).toHaveBeenCalledWith('u1', REQ);
    });

    it('re-attach is checked BEFORE budget (a retry post-budget still re-attaches)', async () => {
      vi.mocked(findRecentChatTurnByRequestId).mockResolvedValue('turn-orig');
      vi.mocked(assertLlmAllowed).mockResolvedValue('user');
      const resp = await POST(chatRequest({ message: 'cześć', requestId: REQ }));
      expect(resp.status).toBe(200);
      expect(await resp.json()).toEqual({ turnId: 'turn-orig' });
    });

    it('a DIFFERENT requestId while a turn is active → 409 busy (a real fork, not a retry)', async () => {
      // No active turn carries THIS requestId (different send) → lookup misses → the unique
      // index makes the enqueue fail → 409, exactly as a genuinely-concurrent 2nd chat should.
      vi.mocked(findRecentChatTurnByRequestId).mockResolvedValue(null);
      vi.mocked(enqueueChatTurnWithUserMessage).mockRejectedValue(new ForkConflict());
      const resp = await POST(chatRequest({ message: 'druga wiadomość', requestId: REQ }));
      expect(resp.status).toBe(409);
      expect(await resp.json()).toEqual({ rejected: 'busy' });
    });

    it('absent requestId → no lookup, today’s behavior (enqueue path unchanged)', async () => {
      const resp = await POST(chatRequest({ message: 'cześć' }));
      expect(resp.status).toBe(200);
      expect(findRecentChatTurnByRequestId).not.toHaveBeenCalled();
      const arg = vi.mocked(enqueueChatTurnWithUserMessage).mock.calls[0]![0];
      expect(arg.payload).not.toHaveProperty('requestId');
    });
  });

  // Shared pre-agent validation/ownership, ported from the OFF-path suites (chat-route-photos /
  // -clips / -onboarding-goal). This block runs BEFORE the durable-flag branch, so the ack path
  // must reject exactly as the in-request path did. Asserted on the ack response ({ turnId } or 4xx).
  describe('shared pre-agent validation + ownership (ported from OFF suites)', () => {
    const CID = '22222222-3333-4444-8555-666666666666';

    it('400 when a photoId is not owned by the user', async () => {
      vi.mocked(getOwnedPhotos).mockResolvedValueOnce([]);
      const resp = await POST(chatRequest({ message: 'foto', photoIds: [PID] }));
      expect(resp.status).toBe(400);
      expect(enqueueChatTurnWithUserMessage).not.toHaveBeenCalled();
    });

    it('400 when message is empty AND there are no photos AND no clip', async () => {
      const resp = await POST(chatRequest({ message: '   ' }));
      expect(resp.status).toBe(400);
      expect(enqueueChatTurnWithUserMessage).not.toHaveBeenCalled();
    });

    it('200 ack when message is empty but photos are attached', async () => {
      vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
        { id: PID, mime: 'image/jpeg', width: 100, height: 60 } as never,
      ]);
      const resp = await POST(chatRequest({ message: '', photoIds: [PID] }));
      expect(resp.status).toBe(200);
      expect(await resp.json()).toEqual({ turnId: 'job-1' });
    });

    it('400 when photoIds contains a duplicate', async () => {
      const resp = await POST(chatRequest({ message: 'foto', photoIds: [PID, PID] }));
      expect(resp.status).toBe(400);
      expect(enqueueChatTurnWithUserMessage).not.toHaveBeenCalled();
    });

    it('400 when the clipId is not owned by the user', async () => {
      vi.mocked(getOwnedClips).mockResolvedValueOnce([]);
      const resp = await POST(chatRequest({ message: 'film', clipId: CID }));
      expect(resp.status).toBe(400);
      expect(enqueueChatTurnWithUserMessage).not.toHaveBeenCalled();
    });

    it('400 when both photos and a clip are present (mutual exclusion)', async () => {
      const resp = await POST(chatRequest({ message: 'oba', clipId: CID, photoIds: [PID] }));
      expect(resp.status).toBe(400);
      expect(getOwnedClips).not.toHaveBeenCalled();
      expect(enqueueChatTurnWithUserMessage).not.toHaveBeenCalled();
    });

    it('200 ack when message is empty but a clip is attached', async () => {
      vi.mocked(getOwnedClips).mockResolvedValueOnce([
        { id: CID, mime: 'video/mp4', durationSec: 12 } as never,
      ]);
      const resp = await POST(chatRequest({ message: '', clipId: CID }));
      expect(resp.status).toBe(200);
      expect(await resp.json()).toEqual({ turnId: 'job-1' });
    });
  });

  // Shared side-effects that ride the ack: clip send-flip + payload, photo order preservation,
  // and the brand-new-user draft bootstrap. Asserted via the enqueue mock's args (the atomic
  // enqueue is where the user row + payload land on the ON path).
  describe('shared pre-agent side effects (ported from OFF suites)', () => {
    const CID = '22222222-3333-4444-8555-666666666666';
    const PID2 = '33333333-4444-4555-8666-777777777777';

    it('clip: marks the clip sent (user-scoped) and threads clip meta + payload.clipId', async () => {
      vi.mocked(getOwnedClips).mockResolvedValueOnce([
        { id: CID, mime: 'video/mp4', durationSec: 12 } as never,
      ]);
      const resp = await POST(chatRequest({ message: 'oceń technikę', clipId: CID }));
      expect(resp.status).toBe(200);
      expect(markClipSent).toHaveBeenCalledWith('u1', CID);
      const arg = vi.mocked(enqueueChatTurnWithUserMessage).mock.calls[0]![0];
      expect(arg.userMetadata).toEqual({ clip: { id: CID, mime: 'video/mp4', durationSec: 12 } });
      expect(arg.payload).toMatchObject({ clipId: CID });
    });

    it('preserves photoIds order in userMetadata.photos regardless of DB row order', async () => {
      // getOwnedPhotos returns rows REVERSED; the metadata must follow the request's photoIds order.
      vi.mocked(getOwnedPhotos).mockResolvedValueOnce([
        { id: PID2, mime: 'image/png', width: 200, height: 120 } as never,
        { id: PID, mime: 'image/jpeg', width: 100, height: 60 } as never,
      ]);
      const resp = await POST(chatRequest({ message: 'dwa zdjęcia', photoIds: [PID, PID2] }));
      expect(resp.status).toBe(200);
      const arg = vi.mocked(enqueueChatTurnWithUserMessage).mock.calls[0]![0];
      expect(arg.userMetadata).toEqual({
        photos: [
          { id: PID, mime: 'image/jpeg', width: 100, height: 60 },
          { id: PID2, mime: 'image/png', width: 200, height: 120 },
        ],
      });
      expect(arg.payload).toMatchObject({ photoIds: [PID, PID2] });
    });

    it('bootstraps a draft on a brand-new user; the enqueued user row carries the draft goal id', async () => {
      // No selection at request start → startNewGoalDraft, then re-read resolves the draft.
      vi.mocked(getSelectedGoal)
        .mockReset()
        .mockResolvedValueOnce(undefined as never)
        .mockResolvedValueOnce({ id: 'draft-1' } as never);
      const resp = await POST(chatRequest({ message: 'Form answers:\n- goal_detail: "80kg"' }));
      expect(resp.status).toBe(200);
      expect(startNewGoalDraft).toHaveBeenCalledWith('u1');
      expect(getSelectedGoal).toHaveBeenCalledTimes(2);
      const arg = vi.mocked(enqueueChatTurnWithUserMessage).mock.calls[0]![0];
      expect(arg.goalId).toBe('draft-1');
      expect(arg.payload).toMatchObject({ goalId: 'draft-1' });
    });
  });
});
