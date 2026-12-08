import { describe, it, expect, vi, beforeEach } from 'vitest';

const { authMock, getSelectedGoalMock, findActiveChatTurnMock, listChatThreadRowsMock } =
  vi.hoisted(() => ({
    authMock: vi.fn(),
    getSelectedGoalMock: vi.fn(),
    findActiveChatTurnMock: vi.fn(),
    listChatThreadRowsMock: vi.fn(),
  }));

vi.mock('@/server/auth', () => ({ auth: (...a: unknown[]) => authMock(...a) }));
vi.mock('@/server/db/queries', () => ({
  getSelectedGoal: (...a: unknown[]) => getSelectedGoalMock(...a),
  findActiveChatTurn: (...a: unknown[]) => findActiveChatTurnMock(...a),
  listChatThreadRows: (...a: unknown[]) => listChatThreadRowsMock(...a),
}));

import { GET } from '@/app/api/chat/history/route';

beforeEach(() => {
  authMock.mockReset();
  getSelectedGoalMock.mockReset();
  findActiveChatTurnMock.mockReset();
  listChatThreadRowsMock.mockReset();
  authMock.mockResolvedValue({ user: { id: 'u1' } });
  getSelectedGoalMock.mockResolvedValue({ id: 'goal-1' });
  listChatThreadRowsMock.mockResolvedValue([]);
  findActiveChatTurnMock.mockResolvedValue(null);
});

describe('GET /api/chat/history', () => {
  it('401 without a session', async () => {
    authMock.mockResolvedValue(null);
    const res = await GET();
    expect(res.status).toBe(401);
    expect(listChatThreadRowsMock).not.toHaveBeenCalled();
  });

  it('returns the goal-scoped thread ascending with ISO createdAt + turnId passthrough', async () => {
    // listChatThreadRows returns ASCENDING rows (the shared page-loader contract).
    listChatThreadRowsMock.mockResolvedValue([
      {
        role: 'user',
        content: 'Cześć.',
        metadata: null,
        source: null,
        createdAt: new Date('2026-06-12T08:00:00.000Z'),
        turnId: null,
      },
      {
        role: 'assistant',
        content: 'Odpowiedź.',
        metadata: { citations: [{ uri: 'https://example.test', title: 'Źródło' }] },
        source: 'chat',
        createdAt: new Date('2026-06-12T09:00:00.000Z'),
        turnId: 'turn-9',
      },
    ]);
    const res = await GET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: { role: string; content: string; createdAt: string; turnId?: string; metadata: unknown }[];
      activeTurnId: string | null;
    };
    expect(body.messages.map((m) => m.content)).toEqual(['Cześć.', 'Odpowiedź.']);
    expect(body.messages[0]!.createdAt).toBe('2026-06-12T08:00:00.000Z');
    // turnId is passed through only when present (the null user row omits it).
    expect(body.messages[0]).not.toHaveProperty('turnId');
    expect(body.messages[1]!.turnId).toBe('turn-9');
    // The full metadata rides along — chatItemsFromRows consumes it client-side.
    expect(body.messages[1]!.metadata).toEqual({
      citations: [{ uri: 'https://example.test', title: 'Źródło' }],
    });
    // The shared thread query is scoped to the resolved selected goal.
    expect(listChatThreadRowsMock).toHaveBeenCalledWith('u1', 'goal-1');
  });

  it('scopes to the null goal when none is selected', async () => {
    getSelectedGoalMock.mockResolvedValue(null);
    const res = await GET();
    expect(res.status).toBe(200);
    expect(listChatThreadRowsMock).toHaveBeenCalledWith('u1', null);
  });

  it('surfaces activeTurnId when a turn is running', async () => {
    findActiveChatTurnMock.mockResolvedValue('turn-live');
    const res = await GET();
    const body = (await res.json()) as { activeTurnId: string | null };
    expect(body.activeTurnId).toBe('turn-live');
    expect(findActiveChatTurnMock).toHaveBeenCalledWith('u1', 'goal-1');
  });

  it('returns activeTurnId null when no turn is running', async () => {
    findActiveChatTurnMock.mockResolvedValue(null);
    const res = await GET();
    const body = (await res.json()) as { activeTurnId: string | null };
    expect(body.activeTurnId).toBeNull();
    expect(findActiveChatTurnMock).toHaveBeenCalledWith('u1', 'goal-1');
  });
});
