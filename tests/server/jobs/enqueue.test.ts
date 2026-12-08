import { describe, it, expect, vi, beforeEach } from 'vitest';

const { enqueueJobMock, findActiveMock } = vi.hoisted(() => ({
  enqueueJobMock: vi.fn(),
  findActiveMock: vi.fn(),
}));

vi.mock('@/server/db/queries', () => ({
  enqueueJob: (...a: unknown[]) => enqueueJobMock(...a),
  findActiveCloseDayJob: (...a: unknown[]) => findActiveMock(...a),
}));

import { enqueueCloseDay, enqueueComebackTurn } from '@/server/jobs/enqueue';

beforeEach(() => {
  enqueueJobMock.mockReset();
  findActiveMock.mockReset();
});

describe('enqueueCloseDay', () => {
  it('returns the existing pending job instead of enqueueing a duplicate', async () => {
    findActiveMock.mockResolvedValue('existing-job');
    const id = await enqueueCloseDay({ userId: 'u1', goalId: 'g1', date: '2026-06-12' });
    expect(id).toBe('existing-job');
    expect(enqueueJobMock).not.toHaveBeenCalled();
  });

  it('enqueues a fresh job when none is active', async () => {
    findActiveMock.mockResolvedValue(null);
    enqueueJobMock.mockResolvedValue('new-job');
    const id = await enqueueCloseDay({ userId: 'u1', goalId: 'g1', date: '2026-06-12' });
    expect(id).toBe('new-job');
    expect(enqueueJobMock).toHaveBeenCalledWith({
      userId: 'u1',
      goalId: 'g1',
      type: 'close_day',
      payload: { date: '2026-06-12' },
    });
  });
});

describe('enqueueComebackTurn', () => {
  it('enqueues a comeback_turn carrying the role tag, resume flag, and goalId in the payload', async () => {
    enqueueJobMock.mockResolvedValue('cb-job');
    const id = await enqueueComebackTurn({ userId: 'u1', goalId: 'g1', resume: true });
    expect(id).toBe('cb-job');
    expect(enqueueJobMock).toHaveBeenCalledWith({
      userId: 'u1',
      goalId: 'g1',
      type: 'comeback_turn',
      payload: { role: 'comeback_opener', resume: true, goalId: 'g1' },
    });
  });

  it('passes resume:false through to the payload', async () => {
    enqueueJobMock.mockResolvedValue('cb-job2');
    await enqueueComebackTurn({ userId: 'u1', goalId: 'g1', resume: false });
    expect(enqueueJobMock).toHaveBeenCalledWith({
      userId: 'u1',
      goalId: 'g1',
      type: 'comeback_turn',
      payload: { role: 'comeback_opener', resume: false, goalId: 'g1' },
    });
  });
});
