// Post-login destination. "Today not done" = a still-`planned` plan item exists for
// today (there is at most one plan item per day per the plan_items_goal_date_uq index).
// No active goal → send to chat, where onboarding lives.
export function landingTarget(input: {
  hasGoal: boolean;
  todayItemStatus: string | null;
}): '/today' | '/chat' {
  if (!input.hasGoal) return '/chat';
  return input.todayItemStatus === 'planned' ? '/today' : '/chat';
}
