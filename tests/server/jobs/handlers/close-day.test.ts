import { describe, it, expect, vi, beforeEach } from 'vitest';

const dayRows = [
  {
    id: 'pi-a',
    goalId: 'g1',
    plannedDate: '2026-05-22',
    type: 'work',
    status: 'done',
    planned: { title: 'Pull A', blocks: [], estimated_duration_min: 45 },
    actual: { blocks: [], felt: 'good' },
    userNotes: 'czułem mocno',
    completedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  },
  {
    id: 'pi-b',
    goalId: 'g1',
    plannedDate: '2026-05-22',
    type: 'mobility',
    status: 'planned',
    planned: { title: 'Mobility flow', blocks: [], estimated_duration_min: 10 },
    actual: null,
    userNotes: null,
    completedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  },
];

// Newest-first, as listRecentChatMessages returns (the handler must reverse to ascending).
// One carries a photo in metadata to prove the shared mapper is used.
const chatRowsDesc = [
  { role: 'assistant', content: 'B newer', createdAt: new Date('2026-05-22T10:00:00Z'), metadata: null },
  {
    role: 'user',
    content: 'A older',
    createdAt: new Date('2026-05-22T09:00:00Z'),
    metadata: { photos: [{ id: 'ph1', mime: 'image/jpeg' }] },
  },
];

// One already-scheduled upcoming day (tomorrow); the other in-range dates have none.
const upcomingRows = [
  {
    id: 'pi-tom',
    goalId: 'g1',
    plannedDate: '2026-05-23',
    type: 'work',
    status: 'planned',
    planned: { title: 'Trening B', blocks: [{ name: 'Blok', exercises: [] }], estimated_duration_min: 40 },
    actual: null,
    userNotes: null,
    completedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  },
];

vi.mock('@/server/db/queries', () => ({
  listPlanItemsForDay: vi.fn(async () => dayRows),
  listRecentChatMessages: vi.fn(async () => chatRowsDesc),
  listPlanItemsInRange: vi.fn(async () => upcomingRows),
}));

import { buildCloseDayAgentInput } from '@/server/jobs/handlers/close-day';
import {
  listPlanItemsForDay,
  listRecentChatMessages,
  listPlanItemsInRange,
} from '@/server/db/queries';

// Mirror of resolvePlannedDate's weekday/relative arithmetic (src/server/agent/context.ts),
// reimplemented locally so this test can assert the close_day clock drives date resolution
// WITHOUT importing context.ts (which pulls @/server/db/client and needs DATABASE_URL). The
// real resolver is covered by plan.test.ts; here we only prove `now` anchors the closed date.
// A weekday resolves FORWARD: its next occurrence ≥ today (today included).
function resolveAgainst(spec: string, now: Date): string {
  const todayIso = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
  const add = (n: number) => {
    const d = new Date(`${todayIso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };
  if (spec === 'dziś') return todayIso;
  if (spec === 'jutro') return add(1);
  // wd is the JS getUTCDay number (Sun=0..Sat=6) of the named weekday; scan the forward
  // 7-day window [today … today+6] for the first date whose weekday matches.
  const wd: Record<string, number> = { pon: 1, wt: 2, sr: 3, czw: 4, pt: 5, sob: 6, nd: 0 };
  for (let i = 0; i < 7; i++) {
    const candidate = add(i);
    if (new Date(`${candidate}T00:00:00Z`).getUTCDay() === wd[spec]!) return candidate;
  }
  throw new Error(`unreachable: no match for ${spec}`);
}

beforeEach(() => {
  vi.mocked(listPlanItemsForDay).mockClear();
  vi.mocked(listRecentChatMessages).mockClear();
  vi.mocked(listPlanItemsInRange).mockClear();
});

const baseArgs = { userId: 'u1', goalId: 'g1', jobId: 'job-x', date: '2026-05-22' };

describe('buildCloseDayAgentInput', () => {
  it('returns AgentInput with invocationContext=close_day and a prompt covering each item', async () => {
    const input = await buildCloseDayAgentInput(baseArgs);
    expect(input.userId).toBe('u1');
    expect(input.activeGoalId).toBe('g1');
    expect(input.jobId).toBe('job-x');
    expect(input.invocationContext).toBe('close_day');
    expect(input.userMessage).toContain('2026-05-22');
    expect(input.userMessage).toContain('pi-a');
    expect(input.userMessage).toContain('pi-b');
    expect(input.userMessage).toContain('Pull A');
    expect(input.userMessage).toContain('Mobility flow');
    expect(input.userMessage).toContain('proactive_chat_message');
  });

  it('queries plan items scoped to the given goalId and date', async () => {
    await buildCloseDayAgentInput(baseArgs);
    expect(listPlanItemsForDay).toHaveBeenCalledWith('g1', '2026-05-22');
  });

  it('seeds recentMessages from chat history, mapped and oldest-first', async () => {
    const input = await buildCloseDayAgentInput(baseArgs);
    expect(listRecentChatMessages).toHaveBeenCalledWith('u1', 'g1', 10);
    expect(input.recentMessages).toHaveLength(2);
    // reversed to ascending: older first
    expect(input.recentMessages[0]).toMatchObject({ role: 'user', content: 'A older' });
    expect(input.recentMessages[1]).toMatchObject({ role: 'assistant', content: 'B newer' });
    // mapped via the shared mapper → photos carried from metadata
    expect(input.recentMessages[0]?.photos).toEqual([{ id: 'ph1', mime: 'image/jpeg' }]);
  });

  it('injects [UPCOMING_PLAN] for the next 3 days, marking unplanned ones', async () => {
    const input = await buildCloseDayAgentInput(baseArgs);
    expect(listPlanItemsInRange).toHaveBeenCalledWith('g1', '2026-05-23', '2026-05-25');
    expect(input.userMessage).toContain('[UPCOMING_PLAN]');
    expect(input.userMessage).toContain('2026-05-23');
    expect(input.userMessage).toContain('Trening B');
    // a day in range with no plan item is flagged
    expect(input.userMessage).toContain('2026-05-24');
    expect(input.userMessage).toContain('niezaplanowane');
  });

  // C1: the turn's `now` must anchor on the day being CLOSED (noon Warsaw on that date),
  // not server-real-time — so the agent's [TEN TYDZIEŃ]/[Teraz] and add_plan_item's
  // resolvePlannedDate both treat the closed day as "today" and "jutro" = closed-date+1.
  it('anchors input.now to noon Warsaw on the closed date (not server-today)', async () => {
    const input = await buildCloseDayAgentInput(baseArgs);
    expect(input.now).toBeInstanceOf(Date);
    // The closed date is 2026-05-22; its local Warsaw wall clock for input.now reads
    // that calendar day at noon (12:00). Warsaw is +2 in May (DST), so noon local = 10:00 UTC.
    const warsaw = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Warsaw',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(input.now!);
    expect(warsaw).toBe('2026-05-22, 12:00');
  });

  // C1: prove the anchored `now` makes weekday/relative date resolution (the SAME arithmetic
  // add_plan_item uses via resolvePlannedDate) treat the closed date as "today": jutro =
  // closed-date+1 and a weekday resolves to its next occurrence ≥ the closed date — not
  // whatever week server-real-time happens to fall in, and never a date before the closed day.
  it("close_day's now drives date resolution relative to the closed date", async () => {
    const input = await buildCloseDayAgentInput(baseArgs);
    // 2026-05-22 is a Friday; the forward window from the closed date is 2026-05-22 → 2026-05-28.
    expect(resolveAgainst('jutro', input.now!)).toBe('2026-05-23');
    expect(resolveAgainst('dziś', input.now!)).toBe('2026-05-22');
    expect(resolveAgainst('pon', input.now!)).toBe('2026-05-25'); // next Monday ≥ the closed date
    expect(resolveAgainst('nd', input.now!)).toBe('2026-05-24'); // upcoming Sunday
  });
});
