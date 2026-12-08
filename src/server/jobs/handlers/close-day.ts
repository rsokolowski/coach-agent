import {
  listPlanItemsForDay,
  listPlanItemsInRange,
  listRecentChatMessages,
} from '@/server/db/queries';
import { buildCloseDayPrompt } from '@/server/jobs/prompts';
import { toAgentRecentMessage } from '@/server/agent/recent-messages';
import { addDays } from '@/lib/ymd';
import { USER_TZ } from '@/lib/format';
import type { AgentInput } from '@/server/agent/types';

export type CloseDayPayload = {
  date: string; // YYYY-MM-DD local-date
};

// How many days past the closed date get full-detail [UPCOMING_PLAN] context.
const UPCOMING_DAYS = 3;

// The instant whose Europe/Warsaw wall clock reads noon on `dateIso`. Used as the
// close_day turn's `now` so the agent's [TEN TYDZIEŃ]/[Teraz] AND add_plan_item's
// resolvePlannedDate both anchor on the day being CLOSED — not server-real-time —
// so "jutro" = closed-date+1 and a weekday resolves to the closed day's week. Noon
// (mid-day) keeps the local calendar date stable across the DST offset, so it never
// drifts a day at a TZ edge. Computes the offset from a noon-UTC probe (Warsaw is
// +1/+2, so noon UTC is always the same calendar day) and corrects to true local noon.
function localNoon(dateIso: string, tz: string = USER_TZ): Date {
  const probe = new Date(`${dateIso}T12:00:00Z`);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(probe);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? '0');
  const localMinutes = get('hour') * 60 + get('minute'); // wall-clock minutes at the probe
  // Shift so the wall clock reads exactly 12:00; offset is whole hours so the math is exact.
  return new Date(probe.getTime() - (localMinutes - 12 * 60) * 60_000);
}

export async function buildCloseDayAgentInput(args: {
  userId: string;
  goalId: string;
  jobId: string;
  date: string;
}): Promise<AgentInput> {
  const fromIso = addDays(args.date, 1);
  const toIso = addDays(args.date, UPCOMING_DAYS);

  const [items, recentDesc, upcomingItems] = await Promise.all([
    listPlanItemsForDay(args.goalId, args.date),
    // Mirror the chat agent: last 10 messages, proactive included (the query applies
    // no source filter). Newest-first from the DB → reverse to oldest-first for context.
    listRecentChatMessages(args.userId, args.goalId, 10),
    listPlanItemsInRange(args.goalId, fromIso, toIso),
  ]);

  const recentMessages = recentDesc.slice().reverse().map(toAgentRecentMessage);

  const byDate = new Map(upcomingItems.map((it) => [it.plannedDate, it]));
  const upcoming = Array.from({ length: UPCOMING_DAYS }, (_, i) => {
    const d = addDays(args.date, i + 1);
    return { date: d, item: byDate.get(d) ?? null };
  });

  const userMessage = buildCloseDayPrompt({ date: args.date, items, upcoming });

  return {
    userId: args.userId,
    goalId: args.goalId,
    activeGoalId: args.goalId,
    userMessage,
    recentMessages,
    invocationContext: 'close_day',
    jobId: args.jobId,
    // Anchor the turn's clock on the day being closed (noon Warsaw), not server-real-time:
    // the preamble's [TEN TYDZIEŃ]/[Teraz] and add_plan_item's resolvePlannedDate both read
    // this, so a weekday or "jutro" in the close-day plan resolves relative to the CLOSED
    // date (jutro = closed-date+1), matching the closed date the prompt already states.
    now: localNoon(args.date),
  };
}
