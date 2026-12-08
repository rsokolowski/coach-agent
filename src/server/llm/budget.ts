import { getConfig } from '@/server/config';
import { getUserLlmSpendSince, getTotalLlmSpendSince } from '@/server/db/queries';
import { isLlmKilled } from '@/server/llm/killswitch';

// Per-user rolling-24h spend cap on the trainer LLM. A safety backstop against runaway
// cost, NOT a UX feature the user is expected to hit. The cap counts ALL of the user's
// LLM spend (trainer + photo describer + exercise research); the trainer dominates and
// the rest is cheap/bounded, so summing everything is the safe, simplest measure.
// Set budgets.trainerDailyUsdPerUser to 0 to disable the gate entirely (kill switch).

const WINDOW_MS = 24 * 60 * 60 * 1000;

export function trainerDailyBudgetUsd(): number {
  return getConfig().budgets.trainerDailyUsdPerUser;
}

export async function isTrainerOverBudget(userId: string, now: Date = new Date()): Promise<boolean> {
  const budget = trainerDailyBudgetUsd();
  if (budget <= 0) return false; // disabled
  const spent = await getUserLlmSpendSince(userId, new Date(now.getTime() - WINDOW_MS));
  return spent >= budget;
}

// App-wide rolling-24h ceiling. 0 = disabled (kill switch is the hard stop).
export function globalDailyBudgetUsd(): number {
  return getConfig().budgets.globalDailyUsd;
}

export async function isGlobalOverBudget(now: Date = new Date()): Promise<boolean> {
  const budget = globalDailyBudgetUsd();
  if (budget <= 0) return false;
  const spent = await getTotalLlmSpendSince(new Date(now.getTime() - WINDOW_MS));
  return spent >= budget;
}

export type LlmBlockReason = 'kill' | 'global' | 'user';

// The single spend gate. Reused at every spend site (loop entry + mid-turn, chat route
// photo-describe, research job). Returns the FIRST blocking reason, or null if allowed.
export async function assertLlmAllowed(
  userId: string,
  now: Date = new Date(),
): Promise<LlmBlockReason | null> {
  if (isLlmKilled(now.getTime())) return 'kill';
  if (await isGlobalOverBudget(now)) return 'global';
  if (await isTrainerOverBudget(userId, now)) return 'user';
  return null;
}
