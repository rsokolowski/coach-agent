import { describe, it, expect, vi, beforeEach } from 'vitest';

const { authMock, rowsRef } = vi.hoisted(() => ({
  authMock: vi.fn(),
  rowsRef: { current: [] as unknown[] },
}));

vi.mock('@/server/auth', () => ({ auth: (...a: unknown[]) => authMock(...a) }));
vi.mock('@/server/db/client', () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ orderBy: () => Promise.resolve(rowsRef.current) }) }),
    }),
  },
}));

import { GET } from '@/app/api/jobs/running/route';

beforeEach(() => {
  authMock.mockReset();
  rowsRef.current = [];
});

describe('GET /api/jobs/running', () => {
  it('401 without a session', async () => {
    authMock.mockResolvedValue(null);
    const res = await GET();
    expect(res.status).toBe(401);
  });

  it('returns the running/pending coach jobs with their close-day date and status', async () => {
    authMock.mockResolvedValue({ user: { id: 'u1' } });
    rowsRef.current = [
      { id: 'j1', type: 'close_day', payload: { date: '2026-06-12' }, status: 'running' },
      { id: 'j2', type: 'close_day', payload: { date: '2026-06-13' }, status: 'pending' },
    ];
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      jobs: [
        { id: 'j1', type: 'close_day', date: '2026-06-12', status: 'running' },
        { id: 'j2', type: 'close_day', date: '2026-06-13', status: 'pending' },
      ],
    });
  });

  it('reports an in-flight chat_turn (D2 composer-lock backstop)', async () => {
    authMock.mockResolvedValue({ user: { id: 'u1' } });
    rowsRef.current = [
      { id: 't1', type: 'chat_turn', payload: {}, status: 'running' },
      { id: 'j1', type: 'close_day', payload: { date: '2026-06-13' }, status: 'pending' },
    ];
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      jobs: [
        { id: 't1', type: 'chat_turn', date: null, status: 'running' },
        { id: 'j1', type: 'close_day', date: '2026-06-13', status: 'pending' },
      ],
    });
  });

  it('reports a background comeback_turn (#5 opener) so the strip lights and the poller fires', async () => {
    authMock.mockResolvedValue({ user: { id: 'u1' } });
    rowsRef.current = [
      { id: 'c1', type: 'comeback_turn', payload: {}, status: 'running' },
    ];
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      jobs: [{ id: 'c1', type: 'comeback_turn', date: null, status: 'running' }],
    });
  });
});
