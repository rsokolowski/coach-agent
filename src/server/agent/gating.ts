import { getGoalById, goalHasLoggedTraining } from '@/server/db/queries';

// Per-turn context gating: which state-dependent prompt sections and tools this turn
// gets. "Onboarding mode" ⇔ the goal this turn operates on is a draft or absent (the
// same draft-is-not-active rule buildPreamble applies). On chat turns the operative
// goal IS the selected goal, so prompt, preamble, and catalog agree; on background
// jobs the preamble still renders the SELECTED goal's context (pre-existing view-path
// behavior) while gating follows the JOB's goal — the job prompt carries the day's
// data either way, and keying gating on the job goal is what keeps complete_goal
// advertised for a close_day that runs while the user is off viewing a fresh draft.
export type TurnGating = {
  onboarding: boolean;
  includeCreateGoal: boolean;
  includeReviseGoal: boolean;
  includeCompleteGoal: boolean;
};

// Include-everything gating for callers that must not trim (none in production today;
// tests use it to exercise the full catalog).
export const FULL_GATING: TurnGating = {
  onboarding: true,
  includeCreateGoal: true,
  includeReviseGoal: true,
  includeCompleteGoal: true,
};

// Keyed on input.activeGoalId (the goal the TURN operates on), not on the user's
// selected-goal pointer: a close_day job for the trained active goal must keep its
// steady-state context (complete_goal advertised, no onboarding playbook) even while
// the user is off viewing a fresh "Nowy cel" draft. Every runAgent caller already
// passes the operative goal — chat passes the selected/draft id, jobs pass the job's.
export async function resolveTurnGating(
  userId: string,
  activeGoalId: string | null | undefined,
): Promise<TurnGating> {
  const goal = activeGoalId ? await getGoalById(userId, activeGoalId) : null;
  const established = goal != null && goal.status !== 'draft';
  // revise_goal is keyed to its server-side freshness gate, not to onboarding: it must
  // stay advertised through the "goal just created, nothing logged yet" correction
  // window (C1) and disappear only once training is logged — when the tool would
  // refuse anyway. toolByName keeps every tool executable regardless, so a call to a
  // hidden tool still gets the tool's own guidance-refusal rather than a loop error.
  const includeReviseGoal = established && !(await goalHasLoggedTraining(goal.id));
  return {
    onboarding: !established,
    includeCreateGoal: !established,
    includeReviseGoal,
    includeCompleteGoal: established,
  };
}
