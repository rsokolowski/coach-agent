// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const order: string[] = [];
// redirect mocked as a no-op (the real one throws to halt rendering) so we can assert
// the call cleanly — and that the op + revalidate ran BEFORE it.
vi.mock('next/navigation', () => ({ redirect: vi.fn((p: string) => { order.push(`redirect:${p}`); }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn((p: string) => { order.push(`revalidate:${p}`); }) }));
vi.mock('@/server/auth-gate', () => ({ requireSession: vi.fn(async () => ({ userId: 'u1' })) }));
vi.mock('@/server/goals/state', () => ({
  switchToGoal: vi.fn(async () => { order.push('switchToGoal'); }),
  startNewGoalDraft: vi.fn(async () => { order.push('startNewGoalDraft'); return { goalId: 'g-draft' }; }),
}));

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { requireSession } from '@/server/auth-gate';
import { switchToGoal, startNewGoalDraft } from '@/server/goals/state';
import { switchGoalAction, newGoalAction } from '@/server/goals/actions';

beforeEach(() => { order.length = 0; vi.clearAllMocks(); });

describe('switchGoalAction', () => {
  it('switches to the goal then revalidates the layout, then redirects to /today?resumed=1, in that order', async () => {
    await switchGoalAction('g-target');
    expect(requireSession).toHaveBeenCalledTimes(1);
    expect(switchToGoal).toHaveBeenCalledWith('u1', 'g-target');
    // The root layout must be revalidated so the header GoalSwitcher trigger updates.
    expect(revalidatePath).toHaveBeenCalledWith('/', 'layout');
    // ?resumed=1 surfaces the goal-aware resume opener on /today.
    expect(redirect).toHaveBeenCalledWith('/today?resumed=1');
    expect(order).toEqual(['switchToGoal', 'revalidate:/', 'redirect:/today?resumed=1']);
  });
});

describe('newGoalAction', () => {
  it('opens a new-goal draft then revalidates the layout, then redirects to /chat, in that order', async () => {
    await newGoalAction();
    expect(requireSession).toHaveBeenCalledTimes(1);
    expect(startNewGoalDraft).toHaveBeenCalledWith('u1');
    expect(revalidatePath).toHaveBeenCalledWith('/', 'layout');
    expect(redirect).toHaveBeenCalledWith('/chat');
    expect(order).toEqual(['startNewGoalDraft', 'revalidate:/', 'redirect:/chat']);
  });
});
