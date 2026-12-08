# Comeback / Missed-Days Reconcile — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a user returns after not closing their training day, `/today` surfaces an "unclosed days" banner that hands off to chat where the coach opens the conversation, reconciles each missed day, and re-plans forward.

**Architecture:** Detection is a single SQL query (past plan_items lacking a `day_summaries` row). The banner deep-links to `/chat?reconcile=1`, which fires a server-initiated SSE turn (`POST /api/chat/reconcile`) with a synthetic, non-persisted opener prompt so the coach speaks first. An always-present `[UNCLOSED_DAYS]` context block grounds the coach; reconcile + re-plan happen on the user's follow-up chat turns using existing tools. The only tool change is relaxing `write_day_summary` to run in `chat` context for past dates.

**Tech Stack:** Next.js 16 App Router, Drizzle ORM (Postgres), `@google/genai`, next-intl, Vitest, Playwright. Spec: `docs/superpowers/specs/2026-06-12-comeback-gap-reconcile-design.md`.

**Note on DB-query testing:** This codebase does not unit-test raw Drizzle queries (they hit Postgres; tests mock at the module boundary per CLAUDE.md). Query functions are covered by the Playwright e2e (Task 10). Consumers of those queries (context block, route) are unit-tested by mocking the query function itself.

---

### Task 1: `listUnclosedDays` query

**Files:**
- Modify: `src/server/db/queries.ts`

- [ ] **Step 1: Add `lt` and `notExists` to the drizzle-orm import**

In `src/server/db/queries.ts` line 1, change:
```typescript
import { and, count, desc, eq, gte, isNotNull, isNull, lte, sql } from 'drizzle-orm';
```
to:
```typescript
import { and, count, desc, eq, gte, isNotNull, isNull, lt, lte, notExists, sql } from 'drizzle-orm';
```

- [ ] **Step 2: Add the query** (place it right after `listPlanItemsForDay`, ~line 60)

```typescript
// Past plan_items (planned_date strictly before today) for a goal that have NO
// day_summaries row — i.e. days the user never closed. A day with zero plan_items
// (rest day / never scheduled) is excluded by construction. Ordered oldest-first so
// callers can derive distinct dates and "earliest" cheaply. todayIso is the user's
// local (Europe/Warsaw) date — pass it in so callers/tests stay deterministic.
export async function listUnclosedDays(goalId: string, todayIso: string) {
  return db
    .select()
    .from(planItems)
    .where(
      and(
        eq(planItems.goalId, goalId),
        lt(planItems.plannedDate, todayIso),
        notExists(
          db
            .select({ one: sql`1` })
            .from(daySummaries)
            .where(
              and(
                eq(daySummaries.goalId, planItems.goalId),
                eq(daySummaries.date, planItems.plannedDate),
              ),
            ),
        ),
      ),
    )
    .orderBy(planItems.plannedDate, planItems.ordinalInDay);
}
```

- [ ] **Step 3: Typecheck**

Run: `pnpm exec tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/server/db/queries.ts
git commit -m "db: listUnclosedDays — past days lacking a day_summary"
```

---

### Task 2: Relax `write_day_summary` to `chat` context for past dates

**Files:**
- Modify: `src/server/agent/tools/day-summary.ts`
- Test: `tests/server/agent/tools/day-summary.test.ts` (create)

- [ ] **Step 1: Write the failing test**

Create `tests/server/agent/tools/day-summary.test.ts`:
```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { upserts } = vi.hoisted(() => ({ upserts: [] as Array<Record<string, unknown>> }));

vi.mock('@/server/db/queries', () => ({
  upsertDaySummary: vi.fn(async (v: Record<string, unknown>) => {
    upserts.push(v);
  }),
}));

// Pin "today" so the past/future guard is deterministic.
vi.mock('@/lib/format', () => ({ todayLocalIso: () => '2026-06-12' }));

import { writeDaySummaryTool } from '@/server/agent/tools/day-summary';
import type { ToolContext } from '@/server/agent/types';

const ctx = (over?: Partial<ToolContext>): ToolContext => ({
  userId: 'u1',
  activeGoalId: 'g1',
  invocationContext: 'close_day',
  ...over,
});

beforeEach(() => {
  upserts.length = 0;
});

describe('write_day_summary', () => {
  it('allows close_day for any date (incl. today)', async () => {
    await writeDaySummaryTool.execute({ date: '2026-06-12', content: 'x' }, ctx());
    expect(upserts).toHaveLength(1);
  });

  it('allows chat for a past date', async () => {
    await writeDaySummaryTool.execute(
      { date: '2026-06-10', content: 'x' },
      ctx({ invocationContext: 'chat' }),
    );
    expect(upserts).toHaveLength(1);
  });

  it('rejects chat for today (user may still train)', async () => {
    await expect(
      writeDaySummaryTool.execute({ date: '2026-06-12', content: 'x' }, ctx({ invocationContext: 'chat' })),
    ).rejects.toThrow();
    expect(upserts).toHaveLength(0);
  });

  it('rejects session_review context', async () => {
    await expect(
      writeDaySummaryTool.execute({ date: '2026-06-10', content: 'x' }, ctx({ invocationContext: 'session_review' })),
    ).rejects.toThrow();
    expect(upserts).toHaveLength(0);
  });
});
```

- [ ] **Step 2: Run it — expect FAIL** (today-from-chat currently throws "close_day jobs" but past-from-chat ALSO throws, so the "allows chat for a past date" case fails)

Run: `pnpm test tests/server/agent/tools/day-summary.test.ts`
Expected: FAIL on "allows chat for a past date".

- [ ] **Step 3: Implement the relaxed gate**

In `src/server/agent/tools/day-summary.ts`:

Add the import at the top (after the existing imports):
```typescript
import { todayLocalIso } from '@/lib/format';
```

Replace the `execute` guard (lines 25-29 currently) — change:
```typescript
  async execute(input, ctx) {
    if (ctx.invocationContext !== 'close_day') {
      throw new Error('write_day_summary can only be called from close_day jobs');
    }
    if (!ctx.activeGoalId) throw new Error('no active goal');
    const parsed = Input.parse(input);
```
to:
```typescript
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal');
    const parsed = Input.parse(input);
    // close_day may summarize any date (incl. today). chat may summarize only PAST
    // days — reconciling a comeback — never today, whose session may still be open.
    if (ctx.invocationContext === 'chat') {
      if (parsed.date >= todayLocalIso()) {
        throw new Error('from chat, write_day_summary is only allowed for past days');
      }
    } else if (ctx.invocationContext !== 'close_day') {
      throw new Error('write_day_summary can only be called from close_day jobs or a chat reconcile');
    }
```

Also update the tool `description` string — change the `"ONLY call from close_day jobs."` sentence to:
```
"Call from close_day jobs (any date), or from chat ONLY to reconcile a PAST day during a comeback."
```

- [ ] **Step 4: Run the test — expect PASS**

Run: `pnpm test tests/server/agent/tools/day-summary.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/server/agent/tools/day-summary.ts tests/server/agent/tools/day-summary.test.ts
git commit -m "agent: allow write_day_summary in chat for past days (comeback reconcile)"
```

---

### Task 3: `[UNCLOSED_DAYS]` context block

**Files:**
- Modify: `src/server/agent/context.ts`
- Test: `tests/server/agent/context.test.ts`

- [ ] **Step 1: Write failing tests for `formatUnclosedDays`**

Append to `tests/server/agent/context.test.ts` (and add `formatUnclosedDays` to the import from `@/server/agent/context`):
```typescript
import { formatUnclosedDays } from '@/server/agent/context';

describe('formatUnclosedDays', () => {
  const item = (date: string, ord: number, over?: Record<string, unknown>) => ({
    id: `id-${date}-${ord}`,
    plannedDate: date,
    ordinalInDay: ord,
    type: 'work',
    status: 'planned',
    planned: { title: `Trening ${date}` },
    actual: null,
    ...over,
  });

  it('returns (brak) when empty', () => {
    expect(formatUnclosedDays([])).toEqual(['(brak)']);
  });

  it('details each day with id, type, title, status', () => {
    const lines = formatUnclosedDays([item('2026-06-10', 0)]);
    expect(lines.join('\n')).toContain('[2026-06-10 Śr]');
    expect(lines.join('\n')).toContain('id-2026-06-10-0');
    expect(lines.join('\n')).toContain('"Trening 2026-06-10"');
    expect(lines.join('\n')).toContain('brak logu');
  });

  it('collapses days older than the most recent 5', () => {
    const items = ['2026-06-01','2026-06-02','2026-06-03','2026-06-04','2026-06-05','2026-06-06','2026-06-07']
      .map((d) => item(d, 0));
    const out = formatUnclosedDays(items).join('\n');
    // 2 oldest collapsed, 5 most-recent detailed.
    expect(out).toContain('+ 2 wcześniejszych niezamkniętych dni (2026-06-01 → 2026-06-02)');
    expect(out).toContain('[2026-06-07');
    expect(out).not.toContain('[2026-06-01');
  });
});
```
(Note: 2026-06-10 is a Wednesday = `Śr`. Verify with the existing `PL_WEEKDAY_SHORT` convention; adjust the expected weekday if the date is changed.)

- [ ] **Step 2: Run — expect FAIL** ("formatUnclosedDays is not exported")

Run: `pnpm test tests/server/agent/context.test.ts -t formatUnclosedDays`
Expected: FAIL.

- [ ] **Step 3: Implement `formatUnclosedDays` + a weekday helper**

In `src/server/agent/context.ts`, after the `PL_WEEKDAY_SHORT` map and `formatLocalTime` (~line 55), add:
```typescript
// Polish short weekday for a plain YYYY-MM-DD (no time/tz component).
function plWeekdayForDate(dateIso: string): string {
  const d = new Date(`${dateIso}T00:00:00Z`);
  return PL_WEEKDAY_SHORT[d.getUTCDay()] ?? '?';
}

// How many of the most-recent unclosed days get full per-item detail; older ones
// collapse to a single count+range line so a long absence can't bloat the prompt.
const UNCLOSED_DETAIL_DAYS = 5;

// Render the [UNCLOSED_DAYS] block body. Items must arrive ordered by (date, ordinal),
// oldest first — exactly what listUnclosedDays returns.
export function formatUnclosedDays(
  items: ReadonlyArray<{
    id: string;
    plannedDate: string;
    ordinalInDay: number;
    type: string;
    status: string;
    planned: unknown;
    actual: unknown;
  }>,
): string[] {
  if (items.length === 0) return ['(brak)'];

  const byDate = new Map<string, (typeof items)[number][]>();
  for (const it of items) {
    const arr = byDate.get(it.plannedDate) ?? [];
    arr.push(it);
    byDate.set(it.plannedDate, arr);
  }
  const dates = [...byDate.keys()]; // ascending (insertion order = query order)
  const recentCount = Math.min(UNCLOSED_DETAIL_DAYS, dates.length);
  const collapsed = dates.slice(0, dates.length - recentCount);
  const detail = dates.slice(dates.length - recentCount);

  const lines: string[] = [];
  if (collapsed.length > 0) {
    lines.push(
      `+ ${collapsed.length} wcześniejszych niezamkniętych dni (${collapsed[0]} → ${collapsed[collapsed.length - 1]})`,
    );
  }
  for (const date of detail) {
    lines.push(`[${date} ${plWeekdayForDate(date)}]`);
    for (const it of byDate.get(date)!) {
      const title = (it.planned as { title?: string })?.title ?? '(bez tytułu)';
      const logged = it.actual ? 'częściowy log' : 'brak logu';
      lines.push(`  - ${it.id} ${it.type} "${title}" (status: ${it.status}, ${logged})`);
    }
  }
  return lines;
}
```

- [ ] **Step 4: Run — expect PASS**

Run: `pnpm test tests/server/agent/context.test.ts -t formatUnclosedDays`
Expected: PASS.

- [ ] **Step 5: Wire the block into `buildPreamble`**

In `src/server/agent/context.ts`:

(a) Add `listUnclosedDays` to the queries import (the `from '@/server/db/queries'` block, ~lines 5-13).

(b) Inside `buildPreamble`, in the `if (activeGoal)` branch: compute today and add the query to the parallel batch. Change the `Promise.all` (currently 5 entries, ~lines 158-164) to include the new query, and capture the local date:
```typescript
    const week = currentWeekBounds(now);
    const todayIso = formatLocalTime(now).slice(0, 10);

    const [goalProfileRow, workbook, planItemsThisWeek, recent, chartDefs, unclosed] =
      await Promise.all([
        readGoalProfile(activeGoal.id),
        readGoalWorkbook(activeGoal.id),
        listCurrentWeekPlan(activeGoal.id, week.start, week.end),
        listRecentSessions(activeGoal.id, 5),
        listChartDefs(activeGoal.id),
        listUnclosedDays(activeGoal.id, todayIso),
      ]);
```

(c) After the `[RECENT_SESSIONS]` section's trailing `sections.push('')` (~line 202), insert:
```typescript
    sections.push('[UNCLOSED_DAYS]');
    for (const line of formatUnclosedDays(unclosed)) sections.push(line);
    sections.push('');
```

- [ ] **Step 6: Update the existing context mocks + add an integration assertion**

In `tests/server/agent/context.test.ts`: add `listUnclosedDays: vi.fn(),` to the `vi.mock('@/server/db/queries', ...)` factory, to the import list, to `resetAllMocks` (`vi.mocked(listUnclosedDays).mockReset();`), and to `setEmptyDefaults` (`vi.mocked(listUnclosedDays).mockResolvedValue([]);`).

Add an integration test (an active goal must be mocked so the branch runs):
```typescript
describe('[UNCLOSED_DAYS] block', () => {
  beforeEach(() => { resetAllMocks(); setEmptyDefaults(); });

  it('renders unclosed days and calls the query with the local date', async () => {
    vi.mocked(getActiveGoal).mockResolvedValue({
      id: 'g1', userId: 'u1', name: 'Cel', status: 'active',
      startedAt: new Date('2026-06-01T00:00:00Z'), targetDate: null,
    } as never);
    vi.mocked(listUnclosedDays).mockResolvedValue([
      { id: 'id-1', plannedDate: '2026-06-10', ordinalInDay: 0, type: 'work',
        status: 'planned', planned: { title: 'Pull A' }, actual: null } as never,
    ]);

    const contents = await buildInitialContents({
      userId: 'u1', activeGoalId: 'g1', userMessage: 'hej', recentMessages: [],
      now: new Date('2026-06-13T09:00:00Z'),
    });
    const preamble = partText(contents[0] as { parts?: Array<{ text?: string }> });
    expect(preamble).toContain('[UNCLOSED_DAYS]');
    expect(preamble).toContain('id-1');
    expect(vi.mocked(listUnclosedDays)).toHaveBeenCalledWith('g1', '2026-06-13');
  });
});
```
(Match the exact `getActiveGoal` row shape the file already uses elsewhere; copy that object if present rather than the `as never` stub.)

- [ ] **Step 7: Run the full context test file — expect PASS**

Run: `pnpm test tests/server/agent/context.test.ts`
Expected: PASS (existing + new).

- [ ] **Step 8: Commit**

```bash
git add src/server/agent/context.ts tests/server/agent/context.test.ts
git commit -m "agent: [UNCLOSED_DAYS] context block with detail-recent/collapse-old"
```

---

### Task 4: `buildComebackOpenerPrompt`

**Files:**
- Modify: `src/server/jobs/prompts.ts`
- Test: `tests/server/jobs/prompts.test.ts` (create)

- [ ] **Step 1: Write the failing test**

Create `tests/server/jobs/prompts.test.ts`:
```typescript
import { describe, it, expect } from 'vitest';
import { buildComebackOpenerPrompt } from '@/server/jobs/prompts';

describe('buildComebackOpenerPrompt', () => {
  const p = buildComebackOpenerPrompt({ unclosedDateCount: 3, earliestDate: '2026-06-09' });

  it('names the gap (count + earliest date)', () => {
    expect(p).toContain('3');
    expect(p).toContain('2026-06-09');
  });
  it('references the [UNCLOSED_DAYS] context block', () => {
    expect(p).toContain('[UNCLOSED_DAYS]');
  });
  it('tells the coach NOT to reconcile or re-plan yet', () => {
    expect(p.toLowerCase()).toContain('nie wywołuj');
    expect(p).toContain('update_past_session');
  });
});
```

- [ ] **Step 2: Run — expect FAIL** ("not exported")

Run: `pnpm test tests/server/jobs/prompts.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** — append to `src/server/jobs/prompts.ts`:

```typescript
// Builds the system-generated synthetic "user message" for the comeback opener turn.
// The user has NOT typed anything — the coach speaks first. Per-day detail is in the
// [UNCLOSED_DAYS] context block; this prompt just frames the opener and forbids acting
// before the user answers.
export function buildComebackOpenerPrompt(args: {
  unclosedDateCount: number;
  earliestDate: string;
}): string {
  const { unclosedDateCount, earliestDate } = args;
  return [
    'Użytkownik właśnie wrócił do aplikacji i otworzył rozmowę. To Ty zaczynasz — użytkownik jeszcze nic nie napisał.',
    `Macie ${unclosedDateCount} niezamkniętych dni (najwcześniejszy: ${earliestDate}). Szczegóły każdego dnia masz w bloku [UNCLOSED_DAYS] w kontekście.`,
    '',
    'Twoje zadanie TERAZ:',
    '1. Przywitaj się ciepło, bez oceniania. Dostosuj ton do długości przerwy — jeden dzień to drobiazg ("widzę, że wczorajszy dzień został otwarty — domkniemy go?"), kilka dni to spokojne "co się działo?".',
    '2. Zapytaj, co faktycznie działo się w te dni (trening? przerwa? choroba? coś innego?).',
    '3. Możesz dołączyć krótki formularz (```form```) z szybkimi opcjami dopasowanymi do sytuacji — np. dla jednego dnia: "zrobione jak w planie / nie trenowałem / inaczej (napiszę)"; dla wielu dni: "nie trenowałem przez te dni / opowiem, co robiłem".',
    '',
    'NIE rób na razie nic więcej. NIE wywołuj teraz update_past_session, write_day_summary ani add_plan_item — najpierw poczekaj na odpowiedź. Uzgodnienie historii i przeplanowanie zrobisz w kolejnej turze, gdy użytkownik odpowie.',
  ].join('\n');
}
```

- [ ] **Step 4: Run — expect PASS**

Run: `pnpm test tests/server/jobs/prompts.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/server/jobs/prompts.ts tests/server/jobs/prompts.test.ts
git commit -m "jobs: buildComebackOpenerPrompt for the coach-opens comeback turn"
```

---

### Task 5: `POST /api/chat/reconcile` route + chat-history query helpers

**Files:**
- Modify: `src/server/db/queries.ts`
- Create: `src/app/api/chat/reconcile/route.ts`
- Test: `tests/server/api/chat-reconcile.test.ts` (create)

- [ ] **Step 1: Add two chat-history helpers to `queries.ts`** (after `listUnclosedDays`)

```typescript
// Most-recent chat message for a goal scope — used to suppress a duplicate comeback
// opener when the last thing in the thread is an unanswered opener.
export async function getLatestChatMessage(userId: string, goalId: string | null) {
  const cond = goalId
    ? and(eq(chatMessages.userId, userId), eq(chatMessages.goalId, goalId))
    : and(eq(chatMessages.userId, userId), isNull(chatMessages.goalId));
  const rows = await db
    .select({ role: chatMessages.role, metadata: chatMessages.metadata, createdAt: chatMessages.createdAt })
    .from(chatMessages)
    .where(cond)
    .orderBy(desc(chatMessages.createdAt))
    .limit(1);
  return rows[0] ?? null;
}

// Recent chat history (newest-first), for seeding agent context on a server-initiated
// turn that has no incoming user message of its own.
export async function listRecentChatMessages(userId: string, goalId: string | null, limit = 10) {
  const cond = goalId
    ? and(eq(chatMessages.userId, userId), eq(chatMessages.goalId, goalId))
    : and(eq(chatMessages.userId, userId), isNull(chatMessages.goalId));
  return db
    .select({ role: chatMessages.role, content: chatMessages.content, createdAt: chatMessages.createdAt, metadata: chatMessages.metadata })
    .from(chatMessages)
    .where(cond)
    .orderBy(desc(chatMessages.createdAt))
    .limit(limit);
}
```

- [ ] **Step 2: Write the failing route test**

Create `tests/server/api/chat-reconcile.test.ts`:
```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { inserts } = vi.hoisted(() => ({ inserts: [] as Array<Record<string, unknown>> }));

vi.mock('@/server/auth', () => ({ auth: vi.fn() }));
vi.mock('@/server/db/queries', () => ({
  getActiveGoal: vi.fn(),
  listUnclosedDays: vi.fn(),
  getLatestChatMessage: vi.fn(),
  listRecentChatMessages: vi.fn(),
}));
vi.mock('@/server/agent/loop', () => ({ runAgent: vi.fn() }));
vi.mock('@/server/db/client', () => ({
  db: { insert: () => ({ values: (v: Record<string, unknown>) => { inserts.push(v); return Promise.resolve(); } }) },
}));

import { auth } from '@/server/auth';
import { getActiveGoal, listUnclosedDays, getLatestChatMessage, listRecentChatMessages } from '@/server/db/queries';
import { runAgent } from '@/server/agent/loop';
import { POST } from '@/app/api/chat/reconcile/route';

async function readSse(resp: Response): Promise<string> {
  const reader = resp.body!.getReader();
  const dec = new TextDecoder();
  let out = '';
  for (;;) { const { value, done } = await reader.read(); if (done) break; out += dec.decode(value); }
  return out;
}

beforeEach(() => {
  inserts.length = 0;
  vi.mocked(auth).mockResolvedValue({ user: { id: 'u1' } } as never);
  vi.mocked(getActiveGoal).mockResolvedValue({ id: 'g1' } as never);
  vi.mocked(getLatestChatMessage).mockResolvedValue(null);
  vi.mocked(listRecentChatMessages).mockResolvedValue([]);
  vi.mocked(runAgent).mockImplementation(async function* () {
    yield { type: 'message_delta', text: 'Cześć' } as never;
    yield { type: 'final', text: 'Cześć, co się działo?' } as never;
  });
});

describe('POST /api/chat/reconcile', () => {
  it('does nothing when there are no unclosed days', async () => {
    vi.mocked(listUnclosedDays).mockResolvedValue([]);
    const resp = await POST();
    await readSse(resp);
    expect(vi.mocked(runAgent)).not.toHaveBeenCalled();
    expect(inserts).toHaveLength(0);
  });

  it('skips when an unanswered opener is already the latest message', async () => {
    vi.mocked(listUnclosedDays).mockResolvedValue([{ plannedDate: '2026-06-10' } as never]);
    vi.mocked(getLatestChatMessage).mockResolvedValue({ role: 'assistant', metadata: { kind: 'comeback_opener' }, createdAt: new Date() } as never);
    const resp = await POST();
    await readSse(resp);
    expect(vi.mocked(runAgent)).not.toHaveBeenCalled();
    expect(inserts).toHaveLength(0);
  });

  it('opens the conversation and persists the opener with kind', async () => {
    vi.mocked(listUnclosedDays).mockResolvedValue([
      { plannedDate: '2026-06-09' } as never,
      { plannedDate: '2026-06-10' } as never,
      { plannedDate: '2026-06-10' } as never,
    ]);
    const resp = await POST();
    const sse = await readSse(resp);
    expect(sse).toContain('co się działo');
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(1);
    const arg = vi.mocked(runAgent).mock.calls[0]![0] as { userMessage: string; invocationContext: string };
    expect(arg.invocationContext).toBe('chat');
    expect(arg.userMessage).toContain('2026-06-09'); // earliest
    expect(arg.userMessage).toContain('2'); // distinct date count
    expect(inserts).toHaveLength(1);
    expect((inserts[0] as { metadata?: { kind?: string } }).metadata?.kind).toBe('comeback_opener');
  });
});
```

- [ ] **Step 3: Run — expect FAIL** ("Cannot find module .../reconcile/route")

Run: `pnpm test tests/server/api/chat-reconcile.test.ts`
Expected: FAIL.

- [ ] **Step 4: Implement the route**

Create `src/app/api/chat/reconcile/route.ts`:
```typescript
import { runAgent } from '@/server/agent/loop';
import { auth } from '@/server/auth';
import { db } from '@/server/db/client';
import { chatMessages } from '@/server/db/schema';
import {
  getActiveGoal,
  getLatestChatMessage,
  listRecentChatMessages,
  listUnclosedDays,
} from '@/server/db/queries';
import { buildComebackOpenerPrompt } from '@/server/jobs/prompts';
import { todayLocalIso } from '@/lib/format';
import { log } from '@/server/log';
import type { AgentEvent, PhotoRef } from '@/server/agent/types';

export const runtime = 'nodejs';

// Server-initiated "coach speaks first" turn. No request body. Re-validates server-side
// that unclosed days exist (the ?reconcile=1 deep-link is untrusted). Streams the opener
// like a normal chat turn; persists ONLY the assistant opener (the synthetic prompt is an
// instruction, never a visible user message). Reconcile + re-plan happen on the user's
// follow-up turns through the normal /api/chat path.
export async function POST() {
  const session = await auth();
  if (!session?.user?.id) return new Response('Unauthorized', { status: 401 });
  const userId = session.user.id;

  const active = await getActiveGoal(userId);
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      let clientGone = false;
      const send = (event: AgentEvent) => {
        if (clientGone) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        } catch {
          clientGone = true;
        }
      };
      try {
        if (!active) return;
        const unclosed = await listUnclosedDays(active.id, todayLocalIso());
        if (unclosed.length === 0) return; // banner was stale

        // Don't stack a second opener on top of an unanswered one.
        const latest = await getLatestChatMessage(userId, active.id);
        if (
          latest?.role === 'assistant' &&
          (latest.metadata as { kind?: string } | null)?.kind === 'comeback_opener'
        ) {
          return;
        }

        const dates = [...new Set(unclosed.map((u) => u.plannedDate))]; // ascending
        const prompt = buildComebackOpenerPrompt({
          unclosedDateCount: dates.length,
          earliestDate: dates[0]!,
        });

        const rows = await listRecentChatMessages(userId, active.id);
        const recentMessages = rows
          .slice()
          .reverse()
          .map((m) => {
            const md = m.metadata as { photos?: PhotoRef[] } | null;
            return {
              role: m.role as 'user' | 'assistant',
              content: m.content,
              createdAt: m.createdAt,
              ...(md?.photos && md.photos.length > 0
                ? { photos: md.photos.map((p) => ({ id: p.id, mime: p.mime })) }
                : {}),
            };
          });

        let finalText = '';
        let finalForm: unknown = null;
        for await (const event of runAgent({
          userId,
          activeGoalId: active.id,
          userMessage: prompt,
          recentMessages,
          invocationContext: 'chat',
        })) {
          send(event);
          if (event.type === 'final') {
            finalText = event.text;
            finalForm = event.form ?? null;
          }
        }

        const metadata: Record<string, unknown> = { kind: 'comeback_opener' };
        if (finalForm) metadata.form = finalForm;
        await db.insert(chatMessages).values({
          userId,
          role: 'assistant',
          source: 'chat',
          content: finalText,
          metadata,
          goalId: active.id,
        });
      } catch (e) {
        log.error({ err: e, userId }, 'reconcile stream error');
        send({ type: 'error', error: e instanceof Error ? e.message : 'unknown error' });
      } finally {
        if (!clientGone) {
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
```

- [ ] **Step 5: Run the route test — expect PASS**

Run: `pnpm test tests/server/api/chat-reconcile.test.ts`
Expected: PASS (3 tests). If the `db.insert` mock shape differs from this codebase's existing API tests, align it with `tests/server/api/chat-proactive.test.ts`.

- [ ] **Step 6: Typecheck + commit**

Run: `pnpm exec tsc --noEmit`
```bash
git add src/server/db/queries.ts src/app/api/chat/reconcile/route.ts tests/server/api/chat-reconcile.test.ts
git commit -m "chat: POST /api/chat/reconcile — coach-opens comeback turn"
```

---

### Task 6: System-prompt comeback guidance

**Files:**
- Modify: `src/server/agent/prompts/system.en.md`

(No automated test — prompt content. Keep it short; English instructions per the localization split.)

- [ ] **Step 1: Document the context block** — in the `# Context layers` section, add a bullet describing `[UNCLOSED_DAYS]`:

```
- **[UNCLOSED_DAYS]** — past days that have plan items but were never closed (no day summary). Each detailed entry gives the plan_item id, date, type, title and status; very old gaps are collapsed to a count. Present whenever such days exist. Never plan on top of unreconciled history — but do not derail an unrelated conversation with it; mention it once if relevant, and otherwise wait for the comeback opener flow.
```

- [ ] **Step 2: Add comeback guidance** — at the end of the `# Invocation contexts` section, add:

```
**Comeback (chat) — reconciling unclosed days.** When `[UNCLOSED_DAYS]` is non-empty you may receive a synthetic opener prompt (the user just returned and has not typed). You speak first: greet warmly, name the gap with tone scaled to its length, ask what happened, optionally attach a quick-answer form. Do NOT reconcile or re-plan in that opening turn. On the user's reply, for EACH unclosed day: call `update_past_session` (`skipped` if they did not train — this clears any fabricated log; or `done` with a corrected `actual`), then `write_day_summary` for that date — writing the summary is what removes the day from `[UNCLOSED_DAYS]` and clears the banner. Then re-plan forward using your judgment (resume / deload / compress) via `add_plan_item` / `update_plan_item` / `delete_plan_item`, including populating today if it is empty. Finish with a short recap in your normal reply (no `proactive_chat_message` in chat).
```

- [ ] **Step 3: Commit**

```bash
git add src/server/agent/prompts/system.en.md
git commit -m "agent: system-prompt guidance for unclosed days + comeback reconcile"
```

---

### Task 7: `/today` banner — strings, component, wiring

**Files:**
- Modify: `messages/pl.json`
- Create: `src/ui/today/UnclosedDaysBanner.tsx`
- Modify: `src/ui/today/TodayClient.tsx`
- Modify: `src/app/(app)/today/page.tsx`
- Test: `tests/ui/today/TodayClient.test.tsx`

- [ ] **Step 1: Add strings** — in `messages/pl.json`, inside the `"Today"` namespace, add:
```json
    "unclosedTitle": "Domknijmy ostatnie dni",
    "unclosedSubtitle": "Masz {count, plural, one {# niezamknięty dzień} few {# niezamknięte dni} many {# niezamkniętych dni} other {# niezamkniętych dni}} od {date}. Opowiedz mi, co się działo — ułożę plan na dziś.",
    "unclosedAction": "Opowiedz trenerowi"
```
(Add a trailing comma to the previous last key as needed; keep valid JSON.)

- [ ] **Step 2: Write failing UI tests** — add to `tests/ui/today/TodayClient.test.tsx` (follow the file's existing render/provider helper and message-loading pattern; the snippet below assumes a `renderTodayClient(props)`-style helper exists — adapt to the actual one):
```typescript
it('shows the unclosed-days banner when there are unclosed days and today is open', () => {
  renderTodayClient({ items: [], today: '2026-06-12', unclosedCount: 3, unclosedEarliestLabel: '9 czerwca' });
  expect(screen.getByText('Domknijmy ostatnie dni')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Opowiedz trenerowi' })).toHaveAttribute('href', '/chat?reconcile=1');
});

it('hides the banner when the day is already closed', () => {
  renderTodayClient({ items: [], today: '2026-06-12', daySummary: 'zamknięte', unclosedCount: 3, unclosedEarliestLabel: '9 czerwca' });
  expect(screen.queryByText('Domknijmy ostatnie dni')).not.toBeInTheDocument();
});

it('hides the banner when there are no unclosed days', () => {
  renderTodayClient({ items: [], today: '2026-06-12', unclosedCount: 0 });
  expect(screen.queryByText('Domknijmy ostatnie dni')).not.toBeInTheDocument();
});
```

- [ ] **Step 3: Run — expect FAIL**

Run: `pnpm test tests/ui/today/TodayClient.test.tsx`
Expected: FAIL.

- [ ] **Step 4: Create `UnclosedDaysBanner`**

Create `src/ui/today/UnclosedDaysBanner.tsx`:
```tsx
'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { CloseDayBanner } from './CloseDayBanner';

export function UnclosedDaysBanner({
  count,
  earliestLabel,
}: {
  count: number;
  earliestLabel: string;
}) {
  const t = useTranslations('Today');
  return (
    <CloseDayBanner
      title={t('unclosedTitle')}
      subtitle={t('unclosedSubtitle', { count, date: earliestLabel })}
      action={
        <Link
          href="/chat?reconcile=1"
          className="inline-flex shrink-0 items-center rounded-md bg-amber-400 px-3 py-1.5 text-sm font-semibold text-black hover:bg-amber-300"
        >
          {t('unclosedAction')}
        </Link>
      }
    />
  );
}
```
(If `CloseDayCard`/`SessionLogger` use a shared primary-button class for the gold CTA, reuse that class instead of the inline one above to stay visually consistent.)

- [ ] **Step 5: Wire into `TodayClient`**

In `src/ui/today/TodayClient.tsx`:
- Add to the props type: `unclosedCount?: number; unclosedEarliestLabel?: string;`
- Destructure them in the function signature.
- Add the import: `import { UnclosedDaysBanner } from './UnclosedDaysBanner';`
- At the very top of the returned fragment (before `{daySummary && <DaySummaryCard .../>}`), add:
```tsx
{!dayClosed && (unclosedCount ?? 0) > 0 && unclosedEarliestLabel && (
  <UnclosedDaysBanner count={unclosedCount!} earliestLabel={unclosedEarliestLabel} />
)}
```

- [ ] **Step 6: Wire the query into the page**

In `src/app/(app)/today/page.tsx`:
- Import: `import { getDaySummary, listUnclosedDays } from '@/server/db/queries';` (merge with the existing `getDaySummary` import).
- Add `listUnclosedDays(activeGoalId, todayIso)` to the `Promise.all` and capture it:
```typescript
  const [rows, summary, unclosed] = await Promise.all([
    db.select().from(planItems).where(and(eq(planItems.goalId, activeGoalId), eq(planItems.plannedDate, todayIso))).orderBy(planItems.ordinalInDay),
    getDaySummary(activeGoalId, todayIso),
    listUnclosedDays(activeGoalId, todayIso),
  ]);
```
- After building `items`, derive the banner props:
```typescript
  const unclosedDates = [...new Set(unclosed.map((u) => u.plannedDate))];
  const unclosedCount = unclosedDates.length;
  const unclosedEarliestLabel =
    unclosedCount > 0
      ? new Intl.DateTimeFormat('pl-PL', { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(
          new Date(`${unclosedDates[0]}T00:00:00Z`),
        )
      : undefined;
```
- Pass to `TodayClient`: add `unclosedCount={unclosedCount}` and `unclosedEarliestLabel={unclosedEarliestLabel}`.

- [ ] **Step 7: Run UI test + typecheck — expect PASS**

Run: `pnpm test tests/ui/today/TodayClient.test.tsx && pnpm exec tsc --noEmit`
Expected: PASS, no type errors.

- [ ] **Step 8: Commit**

```bash
git add messages/pl.json src/ui/today/UnclosedDaysBanner.tsx src/ui/today/TodayClient.tsx "src/app/(app)/today/page.tsx" tests/ui/today/TodayClient.test.tsx
git commit -m "ui: unclosed-days banner on /today linking to comeback chat"
```

---

### Task 8: `?reconcile=1` chat trigger

**Files:**
- Modify: `src/ui/chat/useChatStream.ts`
- Modify: `src/ui/chat/chatClient.ts`
- Modify: `src/ui/chat/ChatPanel.tsx`

- [ ] **Step 1: Add a URL-agnostic SSE consumer to `chatClient.ts`**

Refactor `streamChat` to delegate to a shared reader so the reconcile endpoint can reuse it. Add to `src/ui/chat/chatClient.ts`:
```typescript
// Consume an SSE stream of ServerEvents from an already-issued fetch Response.
async function consumeSse(resp: Response, onEvent: (ev: ServerEvent) => void): Promise<void> {
  if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop() ?? '';
    for (const block of blocks) {
      if (!block.startsWith('data: ')) continue;
      let ev: ServerEvent;
      try { ev = JSON.parse(block.slice(6)); } catch { continue; }
      onEvent(ev);
    }
  }
}

// POST /api/chat/reconcile and forward each SSE event (coach-opens comeback turn).
export async function streamReconcile(onEvent: (ev: ServerEvent) => void): Promise<void> {
  const resp = await fetch('/api/chat/reconcile', { method: 'POST' });
  await consumeSse(resp, onEvent);
}
```
Then change `streamChat`'s reader loop to call `await consumeSse(resp, onEvent);` after the existing `if (!resp.ok || !resp.body) throw ...` check (or simply `return consumeSse(resp, onEvent);`). Keep behavior identical.

- [ ] **Step 2: Add a `runReconcile` method to `useChatStream`**

In `src/ui/chat/useChatStream.ts`:
- Import `streamReconcile`: `import { applyEvent, streamChat, streamReconcile, type ChatItem } from './chatClient';`
- Add this function inside the hook (mirrors `send`, but with no user bubble — the coach speaks first):
```typescript
  async function runReconcile() {
    if (busyRef.current) return;
    const nowIso = new Date().toISOString();
    // Append an empty assistant bubble for the opener to stream into.
    setItems((prev) => [...prev, { kind: 'assistant', text: '', toolChips: [], createdAt: nowIso }]);
    setBusy(true);
    busyRef.current = true;
    try {
      await streamReconcile((ev) => setItems((prev) => applyEvent(prev, ev)));
    } catch {
      // Opener failed silently: drop the empty bubble so we don't leave a blank assistant turn.
      setItems((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.kind === 'assistant' && last.text === '' && last.toolChips.length === 0) {
          return prev.slice(0, -1);
        }
        return prev;
      });
    } finally {
      setBusy(false);
      busyRef.current = false;
      flushProactive();
    }
  }
```
- Return it: `return { items, busy, send, submitForm, appendProactive, runReconcile };`

- [ ] **Step 3: Fire it from `ChatPanel` on `?reconcile=1`**

In `src/ui/chat/ChatPanel.tsx`:
- Add imports: `import { useEffect, useRef } from 'react';` (merge with existing react imports) and `import { useRouter, useSearchParams } from 'next/navigation';`
- Pull `runReconcile` from the hook: `const { items, busy, send, submitForm, appendProactive, runReconcile } = useChatStream(initial);`
- Add:
```typescript
  const searchParams = useSearchParams();
  const router = useRouter();
  const reconcileFired = useRef(false);
  useEffect(() => {
    if (searchParams.get('reconcile') !== '1' || reconcileFired.current) return;
    reconcileFired.current = true;
    // Drop the param immediately so a reload/back doesn't re-fire the opener.
    router.replace('/chat');
    void runReconcile();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
```
(The empty dep array is intentional — fire exactly once on mount; the ref + `router.replace` are belt-and-suspenders. If the project's lint forbids the disable comment, include `searchParams`, `router`, `runReconcile` in deps and rely on the `reconcileFired` ref for once-only.)

- [ ] **Step 4: Typecheck + run chat tests**

Run: `pnpm exec tsc --noEmit && pnpm test tests/ui/chat`
Expected: no type errors; existing chat tests still pass.

- [ ] **Step 5: Commit**

```bash
git add src/ui/chat/chatClient.ts src/ui/chat/useChatStream.ts src/ui/chat/ChatPanel.tsx
git commit -m "chat: fire comeback opener on /chat?reconcile=1"
```

---

### Task 9: Mock LLM — comeback opener + reconcile follow-up

**Files:**
- Modify: `src/server/llm/gemini-mock.ts`

- [ ] **Step 1: Give `pickChunks` access to the full request text**

The opener's plan_item ids live in the `[UNCLOSED_DAYS]` preamble, not in the last user message. Thread the joined request text in:
- At the `pickChunks` call site, compute and pass the full text. Add a helper near the existing `lastUserText`:
```typescript
function allRequestText(params: { contents?: Array<{ parts?: Array<{ text?: string }> }> }): string {
  return (params.contents ?? [])
    .flatMap((c) => (c.parts ?? []).map((p) => p.text ?? ''))
    .join('\n');
}
```
- Change `pickChunks(lastText, hasToolResult, hasImage)` to `pickChunks(lastText, hasToolResult, hasImage, fullText)` and pass `allRequestText(params)` at the call site.

- [ ] **Step 2: Add the opener branch** (place it BEFORE the `zamykasz dzień` close_day branch)

```typescript
  // Comeback opener: the synthetic opener prompt says the user "wrócił do aplikacji".
  // Greet + emit a quick-answer form. No reconcile yet (the opener IS the assistant turn).
  if (lower.includes('wrócił do aplikacji') && !hasToolResult) {
    const form = {
      questions: [
        {
          type: 'single_select',
          key: 'co_sie_dzialo',
          question: 'Co się działo w te dni?',
          options: [
            { value: 'nie_trenowalem', label: 'Nie trenowałem przez te dni' },
            { value: 'opowiem', label: 'Opowiem szczegóły' },
          ],
        },
      ],
    };
    return [
      {
        candidates: [{
          content: {
            parts: [
              { text: '[MOCK] Hej! Widzę, że mamy kilka niezamkniętych dni. Co się działo?' },
              { text: '\n```form\n' + JSON.stringify(form) + '\n```' },
            ],
          },
        }],
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20 },
      },
    ];
  }
```

- [ ] **Step 3: Add the reconcile follow-up branch** (also before the close_day branch; uses `fullText` to recover the unclosed id+date from the `[UNCLOSED_DAYS]` block)

```typescript
  // Reconcile follow-up: the user answered "nie trenowałem". Mark the unclosed day
  // skipped + write its summary (clears the banner) + plan today. Extract the id/date
  // from the [UNCLOSED_DAYS] block scoped substring so we don't grab an unrelated uuid.
  if (lower.includes('nie trenowałem') && !hasToolResult) {
    const block = fullText.split('[UNCLOSED_DAYS]')[1] ?? '';
    const id = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(block)?.[1];
    const date = /\[(\d{4}-\d{2}-\d{2}) /.exec(block)?.[1];
    if (id && date) {
      return [
        {
          candidates: [{
            content: {
              parts: [
                { functionCall: { id: 'fc_rec_skip', name: 'update_past_session', args: { id, status: 'skipped' } } },
                { functionCall: { id: 'fc_rec_sum', name: 'write_day_summary', args: { date, content: '[MOCK] Dzień pominięty — wracamy do gry bez wyrzutów.' } } },
                { functionCall: { id: 'fc_rec_plan', name: 'add_plan_item', args: { date: todayLocalIso(), ordinal: 0, type: 'work', planned: { title: '[MOCK] Powrót: lekki trening', blocks: [] } } } },
              ],
            },
          }],
          usageMetadata: { promptTokenCount: 60, candidatesTokenCount: 30 },
        },
      ];
    }
  }
```
Add `import { todayLocalIso } from '@/lib/format';` to the mock file if not present. (After the tool calls run, the loop re-invokes the mock with `hasToolResult = true`, which falls through to the default text branch and terminates the turn.)

- [ ] **Step 4: Sanity typecheck**

Run: `pnpm exec tsc --noEmit`
Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/server/llm/gemini-mock.ts
git commit -m "test: mock comeback opener + reconcile follow-up tool calls"
```

---

### Task 10: E2E — past unclosed day → banner → reconcile clears it

**Files:**
- Modify: `src/app/api/dev/seed-plan-item/route.ts`
- Modify: `e2e/walkthrough.spec.ts`

- [ ] **Step 1: Let the dev seeder target a past date**

In `src/app/api/dev/seed-plan-item/route.ts`, read an optional `daysAgo` from the body and use it for both the cleanup-delete and the insert. Change the body parse:
```typescript
  const body = (await req.json().catch(() => null)) as { withVideo?: boolean; daysAgo?: number } | null;
```
Replace `const todayIso = todayLocalIso();` with a computed seed date:
```typescript
  const daysAgo = Math.max(0, Math.floor(body?.daysAgo ?? 0));
  const seedDate = new Date(`${todayLocalIso()}T00:00:00Z`);
  seedDate.setUTCDate(seedDate.getUTCDate() - daysAgo);
  const seedIso = seedDate.toISOString().slice(0, 10);
```
Then use `seedIso` everywhere the route currently uses `todayIso` (the cleanup `delete().where(... eq(planItems.plannedDate, todayIso) ...)` and the insert's `plannedDate: todayIso`). Return `plan_item_id` and the date.

- [ ] **Step 2: Add the e2e test** — append to `e2e/walkthrough.spec.ts`:
```typescript
test('comeback: an unclosed past day shows the banner and reconciling clears it', async ({ page }) => {
  await devLogin(page, 'comeback');

  // Seed profile + goal via the mock chat paths.
  await page.getByPlaceholder('Napisz wiadomość...').fill('zaktualizuj profil');
  await chatSendButton(page).click();
  await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });
  await page.getByPlaceholder('Napisz wiadomość...').fill('utworz cel testowy');
  await chatSendButton(page).click();
  await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

  // Seed a plan_item 3 days ago and never close it.
  const seedResp = await page.request.post('/api/dev/seed-plan-item', { data: { daysAgo: 3 } });
  expect(seedResp.ok()).toBeTruthy();

  // /today shows the unclosed-days banner.
  await page.goto('/today');
  await expect(page.getByText('Domknijmy ostatnie dni')).toBeVisible();

  // Tap it → lands in chat, coach opens with a form.
  await page.getByRole('link', { name: 'Opowiedz trenerowi' }).click();
  await expect(page).toHaveURL(/\/chat/);
  await expect(page.getByText('[MOCK] Hej!', { exact: false })).toBeVisible({ timeout: 15_000 });

  // Answer "nie trenowałem" via the quick-answer form, submit.
  await page.getByText('Nie trenowałem przez te dni').click();
  await page.getByRole('button', { name: 'Wyślij odpowiedzi' }).click();
  await expect(page.getByText('Narzędzie wykonane').first()).toBeVisible({ timeout: 15_000 });

  // Banner is gone on /today (the day now has a summary).
  await page.goto('/today');
  await expect(page.getByText('Domknijmy ostatnie dni')).toHaveCount(0);
});
```
(If the StructuredForm option renders as a radio rather than plain text, select it via its label/role per the `StructuredForm.tsx` aria pattern noted in CLAUDE.md. Confirm the submit button label is "Wyślij odpowiedzi".)

- [ ] **Step 3: Run e2e** (requires `LLM_MOCK=true` and the dev stack up — confirm stack ownership first per the concurrent-sessions note)

Run: `pnpm test:e2e -- -g "comeback"`
Expected: PASS. First run after a route addition can flake on cold compile — rerun once before investigating.

- [ ] **Step 4: Commit**

```bash
git add "src/app/api/dev/seed-plan-item/route.ts" e2e/walkthrough.spec.ts
git commit -m "test: e2e comeback flow — banner, opener, reconcile clears the day"
```

---

## Final verification (after all tasks)

- [ ] `pnpm exec tsc --noEmit` — clean
- [ ] `pnpm lint` — clean
- [ ] `pnpm test` — all host-side tests pass
- [ ] `pnpm test:e2e` — walkthrough passes (mock on, stack up)
- [ ] `/code-review` on the full diff (medium effort; high if the diff is large). Address critical/major findings, re-run until clean.

---

## Self-review (plan vs. spec)

- **Detection (spec §1):** Task 1 (`listUnclosedDays`). ✓
- **Banner (spec §2):** Task 7 (strings, `UnclosedDaysBanner`, page wiring). ✓
- **Coach-opens hand-off (spec §3):** Task 5 (route, non-persisted synthetic prompt, duplicate guard), Task 8 (`?reconcile=1` trigger). ✓
- **`[UNCLOSED_DAYS]` block + collapse-old (spec §4):** Task 3. ✓
- **Quick-answer form (spec §5):** opener emits a `form` (Task 6 guidance + Task 9 mock); rendered by existing `StructuredForm`. ✓
- **Reconcile + re-plan + write_day_summary gate (spec §6):** Task 2 (gate), Task 6 (prompt guidance). ✓
- **Testing (spec §Testing):** unit Tasks 2–5; e2e Task 10; mock Task 9. ✓

Type consistency: `unclosedCount` / `unclosedEarliestLabel` (page → TodayClient → banner), `metadata.kind === 'comeback_opener'` (route persist ↔ route guard ↔ duplicate-opener test), `runReconcile` (useChatStream ↔ ChatPanel), `buildComebackOpenerPrompt({ unclosedDateCount, earliestDate })` (prompt ↔ route ↔ test) — all consistent across tasks.
```
