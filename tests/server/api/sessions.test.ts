import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const {
  authMock,
  getActiveGoalMock,
  selectRows,
  updateCalls,
  enqueueCloseDayMock,
  returningRows,
  UUID,
} = vi.hoisted(() => ({
  authMock: vi.fn(),
  getActiveGoalMock: vi.fn(),
  selectRows: { current: [] as unknown[] },
  updateCalls: [] as Array<Record<string, unknown>>,
  enqueueCloseDayMock: vi.fn(),
  returningRows: { current: [{ id: '11111111-2222-4333-8444-555555555555' }] as unknown[] },
  UUID: '11111111-2222-4333-8444-555555555555',
}));

vi.mock('@/server/auth', () => ({ auth: (...a: unknown[]) => authMock(...a) }));
vi.mock('@/server/db/queries', () => ({
  getActiveGoal: (...a: unknown[]) => getActiveGoalMock(...a),
  hasAcceptedCurrentTerms: vi.fn().mockResolvedValue(true),
}));
vi.mock('@/server/jobs/enqueue', () => ({
  enqueueCloseDay: (...a: unknown[]) => enqueueCloseDayMock(...a),
}));
vi.mock('@/server/log', () => ({ log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));
vi.mock('@/server/db/client', () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: () => Promise.resolve(selectRows.current) }) }),
    }),
    update: () => ({
      set: (vals: Record<string, unknown>) => ({
        where: (condition: unknown) => {
          updateCalls.push({ vals, condition });
          return { returning: () => Promise.resolve(returningRows.current) };
        },
      }),
    }),
  },
}));

import { PATCH, POST } from '@/app/api/sessions/route';
import { __resetRateLimit } from '@/server/ratelimit';

// completed + notes are the new ActualExerciseSchema fields — the strict zod
// schema rejects unknown keys, so this payload passing validation IS the schema test.
const VALID_ACTUAL = {
  blocks: [
    {
      name: 'Główna praca',
      exercises: [
        { exercise_name: 'podciąganie', sets: [{ reps: 5 }], completed: true, notes: 'łatwe' },
      ],
    },
  ],
};

function patchReq(body: unknown): NextRequest {
  return new Request('http://test.local/api/sessions', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

function postReq(body: unknown): NextRequest {
  return new Request('http://test.local/api/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

beforeEach(() => {
  __resetRateLimit();
  authMock.mockReset();
  getActiveGoalMock.mockReset();
  enqueueCloseDayMock.mockReset();
  selectRows.current = [];
  updateCalls.length = 0;
  returningRows.current = [{ id: UUID }];
  authMock.mockResolvedValue({ user: { id: 'user-1' } });
  getActiveGoalMock.mockResolvedValue({ id: 'goal-1' });
});

describe('PATCH /api/sessions (draft save)', () => {
  it('401 without a session', async () => {
    authMock.mockResolvedValue(null);
    const res = await PATCH(patchReq({ plan_item_id: UUID, actual: VALID_ACTUAL }));
    expect(res.status).toBe(401);
  });

  it('400 on invalid body', async () => {
    const res = await PATCH(patchReq({ plan_item_id: 'not-a-uuid', actual: VALID_ACTUAL }));
    expect(res.status).toBe(400);
  });

  it('409 without an active goal', async () => {
    getActiveGoalMock.mockResolvedValue(null);
    const res = await PATCH(patchReq({ plan_item_id: UUID, actual: VALID_ACTUAL }));
    expect(res.status).toBe(409);
  });

  it('404 when the item belongs to another goal', async () => {
    selectRows.current = [{ id: UUID, goalId: 'other-goal', status: 'planned' }];
    const res = await PATCH(patchReq({ plan_item_id: UUID, actual: VALID_ACTUAL }));
    expect(res.status).toBe(404);
  });

  it('409 once the item is no longer planned', async () => {
    selectRows.current = [{ id: UUID, goalId: 'goal-1', status: 'done' }];
    const res = await PATCH(patchReq({ plan_item_id: UUID, actual: VALID_ACTUAL }));
    expect(res.status).toBe(409);
  });

  it('saves the draft without touching status and enqueues nothing', async () => {
    selectRows.current = [{ id: UUID, goalId: 'goal-1', status: 'planned' }];
    // A draft save never finalizes or closes — only POST does.
    const res = await PATCH(patchReq({ plan_item_id: UUID, actual: VALID_ACTUAL }));
    expect(res.status).toBe(200);
    expect(updateCalls).toHaveLength(1);
    const { vals, condition } = updateCalls[0]! as {
      vals: Record<string, unknown>;
      condition: unknown;
    };
    expect(vals.actual).toEqual(VALID_ACTUAL);
    expect(vals).not.toHaveProperty('status');
    expect(vals).not.toHaveProperty('completedAt');
    expect(condition).toBeTruthy();
    expect(enqueueCloseDayMock).not.toHaveBeenCalled();
  });

  it('409 when the atomic write loses a race with POST finalization', async () => {
    selectRows.current = [{ id: UUID, goalId: 'goal-1', status: 'planned' }];
    returningRows.current = [];
    const res = await PATCH(patchReq({ plan_item_id: UUID, actual: VALID_ACTUAL }));
    expect(res.status).toBe(409);
  });
});

describe('POST /api/sessions (finalize)', () => {
  it('401 without a session', async () => {
    authMock.mockResolvedValue(null);
    const res = await POST(postReq({ plan_item_id: UUID, actual: VALID_ACTUAL }));
    expect(res.status).toBe(401);
  });

  it('400 on invalid body', async () => {
    const res = await POST(postReq({ plan_item_id: 'not-a-uuid', actual: VALID_ACTUAL }));
    expect(res.status).toBe(400);
  });

  it('409 without an active goal', async () => {
    getActiveGoalMock.mockResolvedValue(null);
    const res = await POST(postReq({ plan_item_id: UUID, actual: VALID_ACTUAL }));
    expect(res.status).toBe(409);
  });

  it('404 when the item belongs to another goal', async () => {
    selectRows.current = [{ id: UUID, goalId: 'other-goal', status: 'planned' }];
    const res = await POST(postReq({ plan_item_id: UUID, actual: VALID_ACTUAL }));
    expect(res.status).toBe(404);
  });

  it('409 when the item is already done', async () => {
    selectRows.current = [{ id: UUID, goalId: 'goal-1', status: 'done' }];
    const res = await POST(postReq({ plan_item_id: UUID, actual: VALID_ACTUAL }));
    expect(res.status).toBe(409);
    expect(enqueueCloseDayMock).not.toHaveBeenCalled();
  });

  it('finalizes: flips status to done and enqueues close_day for the item date once', async () => {
    selectRows.current = [
      { id: UUID, goalId: 'goal-1', status: 'planned', plannedDate: '2026-06-12' },
    ];
    enqueueCloseDayMock.mockResolvedValue('close-job-1');
    const res = await POST(postReq({ plan_item_id: UUID, actual: VALID_ACTUAL }));
    expect(res.status).toBe(200);
    expect(updateCalls).toHaveLength(1);
    const { vals } = updateCalls[0]! as { vals: Record<string, unknown> };
    expect(vals.actual).toEqual(VALID_ACTUAL);
    expect(vals.status).toBe('done');
    expect(vals).toHaveProperty('completedAt');
    // Logging the session IS closing the day — one close_day job, no separate review.
    expect(enqueueCloseDayMock).toHaveBeenCalledTimes(1);
    expect(enqueueCloseDayMock).toHaveBeenCalledWith({
      userId: 'user-1',
      goalId: 'goal-1',
      date: '2026-06-12',
    });
    const body = (await res.json()) as { job_id?: string | null };
    expect(body.job_id).toBe('close-job-1');
  });

  it('409 and NO enqueue when the atomic write loses a finalization race', async () => {
    selectRows.current = [{ id: UUID, goalId: 'goal-1', status: 'planned' }];
    returningRows.current = [];
    const res = await POST(postReq({ plan_item_id: UUID, actual: VALID_ACTUAL }));
    expect(res.status).toBe(409);
    expect(enqueueCloseDayMock).not.toHaveBeenCalled();
  });
});
