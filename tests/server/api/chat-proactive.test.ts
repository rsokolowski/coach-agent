import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const { authMock, getSelectedGoalMock, markReadMock, rowsRef, whereSpy } = vi.hoisted(() => ({
  authMock: vi.fn(),
  getSelectedGoalMock: vi.fn(),
  markReadMock: vi.fn(),
  rowsRef: { current: [] as unknown[] },
  // Captures the WHERE condition the route builds so a test can assert the query
  // is scoped to the goal id the route resolved (not just what markProactiveRead got).
  whereSpy: vi.fn(),
}));

vi.mock('@/server/auth', () => ({ auth: (...a: unknown[]) => authMock(...a) }));
vi.mock('@/server/db/queries', () => ({
  getSelectedGoal: (...a: unknown[]) => getSelectedGoalMock(...a),
  markProactiveRead: (...a: unknown[]) => markReadMock(...a),
}));
vi.mock('@/server/db/client', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (cond: unknown) => {
          whereSpy(cond);
          return { orderBy: () => Promise.resolve(rowsRef.current) };
        },
      }),
    }),
  },
}));

// drizzle's `eq`/`isNull`/`and` are mocked to plain markers so a test can read back which
// column/value the route's goalCond pinned, without depending on drizzle SQL-AST internals.
vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return {
    ...actual,
    eq: (col: unknown, val: unknown) => ({ __op: 'eq', col, val }),
    isNull: (col: unknown) => ({ __op: 'isNull', col }),
    and: (...conds: unknown[]) => ({ __op: 'and', conds }),
  };
});

import { chatMessages } from '@/server/db/schema';

// Pull the goal-scoping clause out of the captured top-level `and(...)` marker.
function capturedGoalCond(): { __op: string; col?: unknown; val?: unknown } | undefined {
  const top = whereSpy.mock.calls.at(-1)?.[0] as { conds?: unknown[] } | undefined;
  return (top?.conds ?? []).find(
    (c): c is { __op: string; col?: unknown; val?: unknown } =>
      typeof c === 'object' && c !== null && (c as { col?: unknown }).col === chatMessages.goalId,
  );
}

import { GET } from '@/app/api/chat/proactive/route';

function req(query: string): NextRequest {
  return {
    nextUrl: new URL(`http://test.local/api/chat/proactive${query}`),
  } as unknown as NextRequest;
}

beforeEach(() => {
  authMock.mockReset();
  getSelectedGoalMock.mockReset();
  markReadMock.mockReset();
  whereSpy.mockReset();
  rowsRef.current = [];
  authMock.mockResolvedValue({ user: { id: 'u1' } });
  getSelectedGoalMock.mockResolvedValue({ id: 'goal-1' });
});

describe('GET /api/chat/proactive', () => {
  it('401 without a session', async () => {
    authMock.mockResolvedValue(null);
    const res = await GET(req('?after=2026-06-12T08:00:00.000Z'));
    expect(res.status).toBe(401);
  });

  it('400 on a missing or malformed after param', async () => {
    expect((await GET(req(''))).status).toBe(400);
    expect((await GET(req('?after=nonsense'))).status).toBe(400);
  });

  it('returns ISO-stamped messages and marks the delivered rows read by id', async () => {
    const newest = new Date('2026-06-12T09:00:00.000Z');
    rowsRef.current = [{ id: 'm1', content: 'Hej!', createdAt: newest }];
    const res = await GET(req('?after=2026-06-12T08:00:00.000Z'));
    expect(res.status).toBe(200);
    // The row id is used to mark-read but is NOT surfaced in the response payload.
    expect(await res.json()).toEqual({
      messages: [{ content: 'Hej!', createdAt: '2026-06-12T09:00:00.000Z' }],
    });
    // Query AND mark-read both scope to the resolved goal id (here the selected goal).
    expect(capturedGoalCond()).toEqual({ __op: 'eq', col: chatMessages.goalId, val: 'goal-1' });
    // Mark by exact id, not a µs-truncated created_at bound (re-delivery regression).
    expect(markReadMock).toHaveBeenCalledWith('u1', 'goal-1', ['m1']);
  });

  it('surfaces a cta stamped on a proactive message via message.metadata', async () => {
    const newest = new Date('2026-06-12T09:00:00.000Z');
    rowsRef.current = [
      { id: 'm1', content: 'Hej!', createdAt: newest, metadata: { cta: 'install_pwa' } },
    ];
    const res = await GET(req('?after=2026-06-12T08:00:00.000Z'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: { content: string; createdAt: string; metadata?: { cta?: string } }[];
    };
    expect(body.messages[0]!.metadata?.cta).toBe('install_pwa');
  });

  it('projects metadata to only the client-consumed keys, dropping internal fields', async () => {
    const newest = new Date('2026-06-12T09:00:00.000Z');
    rowsRef.current = [
      {
        id: 'm1',
        content: 'Hej!',
        createdAt: newest,
        // A mix of client-consumed keys (form) and internal-only keys (formAnswers,
        // exerciseContext, photos) the client never reads off a proactive row.
        metadata: {
          form: { questions: [] },
          citations: [{ n: 1 }],
          formAnswers: [{ key: 'x', label: 'X', value: 'y' }],
          exerciseContext: { exerciseName: 'Martwy ciąg' },
          photos: [{ id: 'p1' }],
        },
      },
    ];
    const res = await GET(req('?after=2026-06-12T08:00:00.000Z'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: { metadata?: Record<string, unknown> }[];
    };
    const md = body.messages[0]!.metadata!;
    expect(Object.keys(md).sort()).toEqual(['citations', 'form']);
    expect(md).not.toHaveProperty('formAnswers');
    expect(md).not.toHaveProperty('exerciseContext');
    expect(md).not.toHaveProperty('photos');
  });

  it('omits metadata when the row carries only non-consumed keys', async () => {
    const newest = new Date('2026-06-12T09:00:00.000Z');
    rowsRef.current = [
      {
        id: 'm1',
        content: 'Hej!',
        createdAt: newest,
        metadata: { formAnswers: [{ key: 'x', label: 'X', value: 'y' }] },
      },
    ];
    const res = await GET(req('?after=2026-06-12T08:00:00.000Z'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Record<string, unknown>[] };
    expect(body.messages[0]).not.toHaveProperty('metadata');
  });

  it('omits metadata for a plain proactive message (no cta)', async () => {
    const newest = new Date('2026-06-12T09:00:00.000Z');
    rowsRef.current = [{ id: 'm1', content: 'Hej!', createdAt: newest, metadata: null }];
    const res = await GET(req('?after=2026-06-12T08:00:00.000Z'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { messages: Record<string, unknown>[] };
    expect(body.messages[0]).not.toHaveProperty('metadata');
  });

  it('does not mark anything read when there are no new messages', async () => {
    rowsRef.current = [];
    const res = await GET(req('?after=2026-06-12T08:00:00.000Z'));
    expect(res.status).toBe(200);
    expect(markReadMock).not.toHaveBeenCalled();
  });

  it('scopes to null goal when no goal is selected', async () => {
    getSelectedGoalMock.mockResolvedValue(null);
    const newest = new Date('2026-06-12T09:00:00.000Z');
    rowsRef.current = [{ id: 'm1', content: 'Hej!', createdAt: newest }];
    const res = await GET(req('?after=2026-06-12T08:00:00.000Z'));
    expect(res.status).toBe(200);
    expect(capturedGoalCond()).toEqual({ __op: 'isNull', col: chatMessages.goalId });
    expect(markReadMock).toHaveBeenCalledWith('u1', null, ['m1']);
  });

  it('scopes to the SELECTED goal: viewing a draft queries the DRAFT (so A\'s active-goal proactive is neither returned nor consumed)', async () => {
    // Selected = a draft (which never has proactive messages); active goal A has an unread
    // proactive stamped goal_id = A. The route must query goal_id = the DRAFT, not A — so the
    // db yields no rows and A's message stays unread (markProactiveRead never fires). We assert
    // the query's goal-scope is the SELECTED draft id: if the route regressed to getActiveGoal,
    // this would pin A instead. Both the query scope and the mark-read pivot on the selected goal.
    getSelectedGoalMock.mockResolvedValue({ id: 'draft-1' });
    rowsRef.current = [];
    const res = await GET(req('?after=2026-06-12T08:00:00.000Z'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ messages: [] });
    expect(capturedGoalCond()).toEqual({ __op: 'eq', col: chatMessages.goalId, val: 'draft-1' });
    expect(markReadMock).not.toHaveBeenCalled();
  });
});
