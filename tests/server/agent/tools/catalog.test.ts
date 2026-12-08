import { describe, it, expect, vi } from 'vitest';

// Only static catalog shapes are inspected — never a tool's execute().
vi.mock('@/server/db/client', () => ({ db: {} }));

import { neutralTools, toolByName } from '@/server/agent/tools';
import { FULL_GATING, type TurnGating } from '@/server/agent/gating';

const STEADY: TurnGating = {
  onboarding: false,
  includeCreateGoal: false,
  includeReviseGoal: false,
  includeCompleteGoal: true,
};

const names = (g: TurnGating) => neutralTools(g).map((t) => t.name);

describe('neutralTools gating', () => {
  it('echo never ships, in any state', () => {
    expect(names(FULL_GATING)).not.toContain('echo');
    expect(names(STEADY)).not.toContain('echo');
    // ...but stays executable for the mock/test paths.
    expect(toolByName.has('echo')).toBe(true);
  });

  it('onboarding mode advertises the goal-lifecycle tools per flags', () => {
    const onboarding = names({
      onboarding: true,
      includeCreateGoal: true,
      includeReviseGoal: false,
      includeCompleteGoal: false,
    });
    expect(onboarding).toContain('create_goal');
    expect(onboarding).not.toContain('revise_goal');
    expect(onboarding).not.toContain('complete_goal');
  });

  it('fresh-goal window keeps revise_goal while create_goal is gone', () => {
    const fresh = names({
      onboarding: false,
      includeCreateGoal: false,
      includeReviseGoal: true,
      includeCompleteGoal: true,
    });
    expect(fresh).toContain('revise_goal');
    expect(fresh).toContain('complete_goal');
    expect(fresh).not.toContain('create_goal');
  });

  it('steady state trims create_goal + revise_goal but keeps complete_goal (close_day needs it)', () => {
    const steady = names(STEADY);
    expect(steady).not.toContain('create_goal');
    expect(steady).not.toContain('revise_goal');
    expect(steady).toContain('complete_goal');
    // The rest of the catalog is untouched.
    expect(steady).toContain('set_plan_day');
    expect(steady).toContain('send_user_message');
  });

  it('hidden tools remain executable via toolByName (graceful-refusal path)', () => {
    for (const name of ['create_goal', 'revise_goal', 'complete_goal']) {
      expect(toolByName.has(name)).toBe(true);
    }
  });
});
