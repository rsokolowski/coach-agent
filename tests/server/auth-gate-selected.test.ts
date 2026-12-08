// @vitest-environment node
import { it, expect, vi, beforeEach } from 'vitest';

vi.mock('next/navigation', () => ({ redirect: vi.fn(() => { throw new Error('REDIRECT'); }) }));
vi.mock('@/server/auth', () => ({ auth: vi.fn() }));
vi.mock('@/server/db/queries', () => ({
  readUserProfile: vi.fn(),
  getActiveGoal: vi.fn(),
  getSelectedGoal: vi.fn(),
}));

import { auth } from '@/server/auth';
import { readUserProfile, getActiveGoal, getSelectedGoal } from '@/server/db/queries';
import { requireOnboarded } from '@/server/auth-gate';

beforeEach(() => vi.resetAllMocks());

it('returns activeGoalId and selectedGoalId; they match when no draft is open', async () => {
  vi.mocked(auth).mockResolvedValue({ user: { id: 'u1', email: 'a@b.c' } } as never);
  vi.mocked(readUserProfile).mockResolvedValue({ data: { notes: 'x' } } as never);
  vi.mocked(getActiveGoal).mockResolvedValue({ id: 'g-active' } as never);
  vi.mocked(getSelectedGoal).mockResolvedValue({ id: 'g-active' } as never);
  const r = await requireOnboarded();
  expect(r).toMatchObject({ activeGoalId: 'g-active', selectedGoalId: 'g-active' });
});

it('selectedGoalId is the draft id when a draft is open', async () => {
  vi.mocked(auth).mockResolvedValue({ user: { id: 'u1', email: 'a@b.c' } } as never);
  vi.mocked(readUserProfile).mockResolvedValue({ data: { notes: 'x' } } as never);
  vi.mocked(getActiveGoal).mockResolvedValue({ id: 'g-active' } as never);
  vi.mocked(getSelectedGoal).mockResolvedValue({ id: 'g-draft', status: 'draft' } as never);
  const r = await requireOnboarded();
  expect(r).toMatchObject({ activeGoalId: 'g-active', selectedGoalId: 'g-draft' });
});
