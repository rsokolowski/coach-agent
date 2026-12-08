import { describe, it, expect, vi, beforeEach } from 'vitest';

const getGoalById = vi.fn();
const goalHasLoggedTraining = vi.fn();
vi.mock('@/server/db/queries', () => ({
  getGoalById: (...args: unknown[]) => getGoalById(...args),
  goalHasLoggedTraining: (...args: unknown[]) => goalHasLoggedTraining(...args),
}));

import { resolveTurnGating } from '@/server/agent/gating';

describe('resolveTurnGating', () => {
  beforeEach(() => {
    getGoalById.mockReset();
    goalHasLoggedTraining.mockReset();
  });

  it('no goal id → onboarding mode: create_goal in, revise/complete out', async () => {
    const g = await resolveTurnGating('u1', null);
    expect(g).toEqual({
      onboarding: true,
      includeCreateGoal: true,
      includeReviseGoal: false,
      includeCompleteGoal: false,
    });
    // No goal → neither query runs.
    expect(getGoalById).not.toHaveBeenCalled();
    expect(goalHasLoggedTraining).not.toHaveBeenCalled();
  });

  it('draft goal → treated exactly like no goal (onboarding mode)', async () => {
    getGoalById.mockResolvedValue({ id: 'g-draft', status: 'draft' });
    const g = await resolveTurnGating('u1', 'g-draft');
    expect(g.onboarding).toBe(true);
    expect(g.includeCreateGoal).toBe(true);
    expect(g.includeReviseGoal).toBe(false);
    expect(g.includeCompleteGoal).toBe(false);
    expect(getGoalById).toHaveBeenCalledWith('u1', 'g-draft');
    expect(goalHasLoggedTraining).not.toHaveBeenCalled();
  });

  it('established goal without logged training → revise_goal stays (C1 window), create_goal gone', async () => {
    getGoalById.mockResolvedValue({ id: 'g1', status: 'active' });
    goalHasLoggedTraining.mockResolvedValue(false);
    const g = await resolveTurnGating('u1', 'g1');
    expect(g).toEqual({
      onboarding: false,
      includeCreateGoal: false,
      includeReviseGoal: true,
      includeCompleteGoal: true,
    });
    expect(goalHasLoggedTraining).toHaveBeenCalledWith('g1');
  });

  it('established goal with logged training → steady state: only complete_goal remains', async () => {
    getGoalById.mockResolvedValue({ id: 'g1', status: 'active' });
    goalHasLoggedTraining.mockResolvedValue(true);
    const g = await resolveTurnGating('u1', 'g1');
    expect(g).toEqual({
      onboarding: false,
      includeCreateGoal: false,
      includeReviseGoal: false,
      includeCompleteGoal: true,
    });
  });

  it('paused goal (comeback/resume turns) is still an established, non-draft goal', async () => {
    getGoalById.mockResolvedValue({ id: 'g2', status: 'paused' });
    goalHasLoggedTraining.mockResolvedValue(true);
    const g = await resolveTurnGating('u1', 'g2');
    expect(g.onboarding).toBe(false);
    expect(g.includeCreateGoal).toBe(false);
  });

  it("someone else's goal id resolves to null → onboarding-safe fallback, not a leak", async () => {
    getGoalById.mockResolvedValue(null); // user-scoped lookup misses
    const g = await resolveTurnGating('u1', 'not-mine');
    expect(g.onboarding).toBe(true);
    expect(goalHasLoggedTraining).not.toHaveBeenCalled();
  });
});
