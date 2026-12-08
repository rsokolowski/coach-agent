# Day-Close UX Overhaul + Chat Timestamps Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One close-day CTA, one trainer message per close, truthful history (skipped days marked skipped), a read-only closed-day view with trainer commentary, a "trainer is working" indicator, and chat timestamps.

**Architecture:** The combined "Zapisz i zamknij dzień" action moves server-side (`POST /api/sessions` with a `close_day` flag enqueues `close_day` instead of `session_review`). Two new agent tools (`update_past_session`, `write_day_summary`) let the close_day job reconcile history and store a per-day summary in a new `day_summaries` table, which the today view and the plan calendar render. A polled `GET /api/jobs/running` endpoint drives a "Trener pracuje..." indicator and live appearance of proactive messages.

**Tech Stack:** Next.js 16 App Router, Drizzle/Postgres, zod, Vitest 4 + Testing Library, Playwright. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-06-12-day-close-ux-design.md`

**Conventions reminders (from CLAUDE.md):**
- No real LLM/DB in tests — mock `@/server/db/client`, `@/server/db/queries`, `@/server/jobs/enqueue` at module boundary.
- Polish UI strings ONLY in `messages/pl.json`. English in code/tools/prompts (with Polish content inside prompts where it's agent-facing content).
- Tool audit is centralized in `src/server/agent/loop.ts:196` — new tools need NO audit code of their own.
- Run host-side: `pnpm test`, `pnpm exec tsc --noEmit`, `pnpm lint`. Migrations: `pnpm db:generate` then inspect SQL.
- Commits: imperative, scoped prefix, no emoji.

---

### Task 1: `day_summaries` table + query helpers + migration

**Files:**
- Modify: `src/server/db/schema.ts` (append after `agentJobEvents`)
- Modify: `src/server/db/queries.ts`
- Create: `drizzle/0007_*.sql` (generated)

- [ ] **Step 1: Add the table to `src/server/db/schema.ts`** (after the `agentJobEvents` export, end of file):

```ts
// ---- Day summaries (close_day commentary; see 2026-06-12-day-close-ux spec) ----

export const daySummaries = pgTable(
  'day_summaries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    goalId: uuid('goal_id')
      .notNull()
      .references(() => goals.id, { onDelete: 'cascade' }),
    date: date('date').notNull(),
    content: text('content').notNull(), // Polish markdown, written by write_day_summary
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('day_summaries_goal_date_uq').on(t.goalId, t.date)],
);
```

- [ ] **Step 2: Add query helpers to `src/server/db/queries.ts`.** Add `daySummaries` to the schema import list at the top, then append at the end of the file:

```ts
// ---- Day summaries ----

export async function upsertDaySummary(args: {
  userId: string;
  goalId: string;
  date: string;
  content: string;
}): Promise<void> {
  await db
    .insert(daySummaries)
    .values({
      userId: args.userId,
      goalId: args.goalId,
      date: args.date,
      content: args.content,
    })
    .onConflictDoUpdate({
      target: [daySummaries.goalId, daySummaries.date],
      set: { content: args.content, updatedAt: new Date() },
    });
}

export async function getDaySummary(goalId: string, dateIso: string) {
  const rows = await db
    .select()
    .from(daySummaries)
    .where(and(eq(daySummaries.goalId, goalId), eq(daySummaries.date, dateIso)))
    .limit(1);
  return rows[0] ?? null;
}

export async function listDaySummaries(goalId: string, fromIso: string, toIso: string) {
  return db
    .select()
    .from(daySummaries)
    .where(
      and(
        eq(daySummaries.goalId, goalId),
        gte(daySummaries.date, fromIso),
        lte(daySummaries.date, toIso),
      ),
    )
    .orderBy(daySummaries.date);
}
```

- [ ] **Step 3: Generate and inspect the migration**

Run: `pnpm db:generate`
Expected: a new `drizzle/0007_<name>.sql` containing `CREATE TABLE "day_summaries"` with the unique index `day_summaries_goal_date_uq` and two FKs. Inspect it; nothing else should change.

- [ ] **Step 4: Type-check**

Run: `pnpm exec tsc --noEmit`
Expected: clean.

- [ ] **Step 5: Commit**

```bash
git add src/server/db/schema.ts src/server/db/queries.ts drizzle/
git commit -m "db: day_summaries table with per-(goal,date) upsert helpers"
```

---

### Task 2: Idempotent close_day enqueue

Both `/api/day/close` and the (upcoming) combined-save path must not create a second `close_day` job for the same (user, goal, date) while one is pending/running.

**Files:**
- Modify: `src/server/db/queries.ts`
- Modify: `src/server/jobs/enqueue.ts`
- Test: `tests/server/jobs/enqueue.test.ts` (new)

- [ ] **Step 1: Write the failing test** `tests/server/jobs/enqueue.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { enqueueJobMock, findActiveMock } = vi.hoisted(() => ({
  enqueueJobMock: vi.fn(),
  findActiveMock: vi.fn(),
}));

vi.mock('@/server/db/queries', () => ({
  enqueueJob: (...a: unknown[]) => enqueueJobMock(...a),
  findActiveCloseDayJob: (...a: unknown[]) => findActiveMock(...a),
}));

import { enqueueCloseDay } from '@/server/jobs/enqueue';

beforeEach(() => {
  enqueueJobMock.mockReset();
  findActiveMock.mockReset();
});

describe('enqueueCloseDay', () => {
  it('returns the existing pending/running job instead of enqueueing a duplicate', async () => {
    findActiveMock.mockResolvedValue('existing-job');
    const id = await enqueueCloseDay({ userId: 'u1', goalId: 'g1', date: '2026-06-12' });
    expect(id).toBe('existing-job');
    expect(enqueueJobMock).not.toHaveBeenCalled();
  });

  it('enqueues a fresh job when none is active', async () => {
    findActiveMock.mockResolvedValue(null);
    enqueueJobMock.mockResolvedValue('new-job');
    const id = await enqueueCloseDay({ userId: 'u1', goalId: 'g1', date: '2026-06-12' });
    expect(id).toBe('new-job');
    expect(enqueueJobMock).toHaveBeenCalledWith({
      userId: 'u1',
      goalId: 'g1',
      type: 'close_day',
      payload: { date: '2026-06-12' },
    });
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `pnpm test tests/server/jobs/enqueue.test.ts`
Expected: FAIL — `findActiveCloseDayJob` doesn't exist / duplicate is enqueued.

- [ ] **Step 3: Add `findActiveCloseDayJob` to `src/server/db/queries.ts`** (next to `enqueueJob`; add `inArray` to the drizzle-orm import):

```ts
// The close-day enqueue guard: an existing pending/running close_day job for the same
// (user, goal, date) is reused instead of duplicated. Not transactional with the
// insert — at n=1 the residual race is accepted.
export async function findActiveCloseDayJob(
  userId: string,
  goalId: string,
  dateIso: string,
): Promise<string | null> {
  const rows = await db
    .select({ id: agentJobs.id })
    .from(agentJobs)
    .where(
      and(
        eq(agentJobs.userId, userId),
        eq(agentJobs.goalId, goalId),
        eq(agentJobs.type, 'close_day'),
        inArray(agentJobs.status, ['pending', 'running']),
        sql`${agentJobs.payload}->>'date' = ${dateIso}`,
      ),
    )
    .limit(1);
  return rows[0]?.id ?? null;
}
```

- [ ] **Step 4: Make `enqueueCloseDay` in `src/server/jobs/enqueue.ts` use the guard:**

```ts
import { enqueueJob, findActiveCloseDayJob } from '@/server/db/queries';
```

```ts
export async function enqueueCloseDay(args: {
  userId: string;
  goalId: string;
  date: string;
}): Promise<string> {
  const existing = await findActiveCloseDayJob(args.userId, args.goalId, args.date);
  if (existing) return existing;
  return enqueueJob({
    userId: args.userId,
    goalId: args.goalId,
    type: 'close_day',
    payload: { date: args.date },
  });
}
```

- [ ] **Step 5: Run tests + type-check**

Run: `pnpm test tests/server/jobs/ && pnpm exec tsc --noEmit`
Expected: PASS (including existing runner/prompts/recover tests).

- [ ] **Step 6: Commit**

```bash
git add src/server/db/queries.ts src/server/jobs/enqueue.ts tests/server/jobs/enqueue.test.ts
git commit -m "jobs: idempotent close_day enqueue per (user, goal, date)"
```

---

### Task 3: `POST /api/sessions` gains `close_day` flag (combined close moves server-side)

When the flag is set: finalize the session, do NOT enqueue `session_review`, enqueue `close_day` for the item's `plannedDate`, return that `job_id`.

**Files:**
- Modify: `src/app/api/sessions/route.ts`
- Test: `tests/server/api/sessions.test.ts`

- [ ] **Step 1: Add failing tests** to `tests/server/api/sessions.test.ts`. Extend the enqueue mock (line 19-21) to expose both wrappers:

```ts
vi.mock('@/server/jobs/enqueue', () => ({
  enqueueSessionReview: (...a: unknown[]) => enqueueMock(...a),
  enqueueCloseDay: (...a: unknown[]) => enqueueCloseDayMock(...a),
}));
```

Add `enqueueCloseDayMock: vi.fn()` to the `vi.hoisted` block, reset it in `beforeEach`, and add to the POST describe block:

```ts
  it('close_day flag: enqueues close_day for the item date, NOT session_review', async () => {
    selectRows.current = [
      { id: UUID, goalId: 'goal-1', status: 'planned', plannedDate: '2026-06-12' },
    ];
    enqueueCloseDayMock.mockResolvedValue('close-job-1');
    const res = await POST(postReq({ plan_item_id: UUID, actual: VALID_ACTUAL, close_day: true }));
    expect(res.status).toBe(200);
    expect(enqueueMock).not.toHaveBeenCalled();
    expect(enqueueCloseDayMock).toHaveBeenCalledWith({
      userId: 'user-1',
      goalId: 'goal-1',
      date: '2026-06-12',
    });
    const body = (await res.json()) as { job_id?: string | null };
    expect(body.job_id).toBe('close-job-1');
  });

  it('without the flag the session_review path is unchanged', async () => {
    selectRows.current = [
      { id: UUID, goalId: 'goal-1', status: 'planned', plannedDate: '2026-06-12' },
    ];
    enqueueMock.mockResolvedValue('review-job');
    const res = await POST(postReq({ plan_item_id: UUID, actual: VALID_ACTUAL }));
    expect(res.status).toBe(200);
    expect(enqueueCloseDayMock).not.toHaveBeenCalled();
    expect(enqueueMock).toHaveBeenCalledTimes(1);
  });
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm test tests/server/api/sessions.test.ts`
Expected: FAIL — `close_day` rejected by the strict-ish schema / `enqueueCloseDay` not exported by the mock target.

- [ ] **Step 3: Implement in `src/app/api/sessions/route.ts`:**

Schema (line 15-18):
```ts
const bodySchema = z.object({
  plan_item_id: z.string().uuid(),
  actual: ActualPayloadSchema,
  close_day: z.boolean().optional(),
});
```

Import (line 9): `import { enqueueSessionReview, enqueueCloseDay } from '@/server/jobs/enqueue';`

Thread the flag through `loadOwnedItem` (add `closeDay: boolean` to the `ok: true` variant and `closeDay: parsed.data.close_day === true` to the return), then replace the enqueue block in `POST` (lines 94-100):

```ts
  let jobId: string | null = null;
  try {
    // Combined save+close: close_day reviews the whole day (including this session),
    // so a separate session_review would just produce a duplicate trainer message.
    jobId = loaded.closeDay
      ? await enqueueCloseDay({ userId, goalId: activeGoalId, date: item.plannedDate })
      : await enqueueSessionReview({ userId, goalId: activeGoalId, planItemId });
  } catch (err) {
    // Logging is sufficient — the session is already persisted.
    log.error({ err, userId, planItemId }, 'failed to enqueue post-session job');
  }
```

(PATCH ignores the flag — drafts never close the day.)

- [ ] **Step 4: Run tests + type-check**

Run: `pnpm test tests/server/api/sessions.test.ts && pnpm exec tsc --noEmit`
Expected: PASS, including all pre-existing cases.

- [ ] **Step 5: Commit**

```bash
git add src/app/api/sessions/route.ts tests/server/api/sessions.test.ts
git commit -m "api: close_day flag on session finalize replaces session_review with close_day"
```

---

### Task 4: `write_day_summary` + `update_past_session` tools, prompts

**Files:**
- Create: `src/server/agent/tools/day-summary.ts`
- Create: `src/server/agent/tools/update-past-session.ts`
- Modify: `src/server/agent/tools/index.ts`
- Modify: `src/server/jobs/prompts.ts` (close-day task list)
- Modify: `src/server/agent/prompts/system.en.md` (Tools section + close_day context)
- Modify: `messages/pl.json` (`Chat.toolLabels`)
- Test: `tests/server/agent/tools/day-summary.test.ts`, `tests/server/agent/tools/update-past-session.test.ts`

- [ ] **Step 1: Write failing test** `tests/server/agent/tools/day-summary.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { upsertMock } = vi.hoisted(() => ({ upsertMock: vi.fn() }));
vi.mock('@/server/db/queries', () => ({
  upsertDaySummary: (...a: unknown[]) => upsertMock(...a),
}));

import { writeDaySummaryTool } from '@/server/agent/tools/day-summary';
import type { ToolContext } from '@/server/agent/types';

const ctx = (over?: Partial<ToolContext>): ToolContext => ({
  userId: 'u1',
  activeGoalId: 'g1',
  invocationContext: 'close_day',
  ...over,
});

beforeEach(() => upsertMock.mockReset());

describe('write_day_summary', () => {
  it('upserts the summary in close_day context', async () => {
    const res = await writeDaySummaryTool.execute(
      { date: '2026-06-12', content: 'Dobry dzień.' },
      ctx(),
    );
    expect(res).toEqual({ ok: true });
    expect(upsertMock).toHaveBeenCalledWith({
      userId: 'u1',
      goalId: 'g1',
      date: '2026-06-12',
      content: 'Dobry dzień.',
    });
  });

  it('rejects chat context', async () => {
    await expect(
      writeDaySummaryTool.execute({ date: '2026-06-12', content: 'x' }, ctx({ invocationContext: 'chat' })),
    ).rejects.toThrow(/close_day/);
  });

  it('rejects a malformed date', async () => {
    await expect(
      writeDaySummaryTool.execute({ date: '12.06.2026', content: 'x' }, ctx()),
    ).rejects.toThrow();
  });

  it('rejects when there is no active goal', async () => {
    await expect(
      writeDaySummaryTool.execute({ date: '2026-06-12', content: 'x' }, ctx({ activeGoalId: undefined })),
    ).rejects.toThrow(/active goal/);
  });
});
```

- [ ] **Step 2: Write failing test** `tests/server/agent/tools/update-past-session.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { selectRows, updateCalls } = vi.hoisted(() => ({
  selectRows: { current: [] as unknown[] },
  updateCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/server/db/client', () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: () => Promise.resolve(selectRows.current) }) }),
    }),
    update: () => ({
      set: (vals: Record<string, unknown>) => ({
        where: () => {
          updateCalls.push(vals);
          return Promise.resolve();
        },
      }),
    }),
  },
}));

import { updatePastSessionTool } from '@/server/agent/tools/update-past-session';
import type { ToolContext } from '@/server/agent/types';

const UUID = '11111111-2222-4333-8444-555555555555';
const ctx = (over?: Partial<ToolContext>): ToolContext => ({
  userId: 'u1',
  activeGoalId: 'g1',
  invocationContext: 'close_day',
  ...over,
});

const baseItem = {
  id: UUID,
  goalId: 'g1',
  status: 'done',
  plannedDate: '2026-06-11',
  completedAt: new Date('2026-06-11T18:00:00Z'),
};

const MINIMAL_ACTUAL = {
  blocks: [{ name: 'A', exercises: [{ exercise_name: 'podciąganie', sets: [{ reps: 3 }] }] }],
};

beforeEach(() => {
  selectRows.current = [baseItem];
  updateCalls.length = 0;
});

describe('update_past_session', () => {
  it('marks an item skipped and clears actual when none is provided', async () => {
    const res = await updatePastSessionTool.execute({ id: UUID, status: 'skipped' }, ctx());
    expect(res).toEqual({ ok: true });
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]).toMatchObject({ status: 'skipped', actual: null, completedAt: null });
  });

  it('replaces actual when provided', async () => {
    await updatePastSessionTool.execute(
      { id: UUID, status: 'done', actual: MINIMAL_ACTUAL },
      ctx(),
    );
    expect(updateCalls[0]).toMatchObject({ status: 'done', actual: MINIMAL_ACTUAL });
  });

  it('keeps existing actual on done without an actual payload', async () => {
    await updatePastSessionTool.execute({ id: UUID, status: 'done' }, ctx());
    expect(updateCalls[0]).not.toHaveProperty('actual');
  });

  it('rejects a future-dated item', async () => {
    selectRows.current = [{ ...baseItem, plannedDate: '2999-01-01', status: 'planned' }];
    await expect(
      updatePastSessionTool.execute({ id: UUID, status: 'skipped' }, ctx()),
    ).rejects.toThrow(/future/);
  });

  it("rejects another goal's item", async () => {
    selectRows.current = [{ ...baseItem, goalId: 'other' }];
    await expect(
      updatePastSessionTool.execute({ id: UUID, status: 'skipped' }, ctx()),
    ).rejects.toThrow(/not found/);
  });

  it('rejects invalid actual payloads', async () => {
    await expect(
      updatePastSessionTool.execute({ id: UUID, status: 'done', actual: { blocks: [] } }, ctx()),
    ).rejects.toThrow();
  });
});
```

- [ ] **Step 3: Run both to verify failure**

Run: `pnpm test tests/server/agent/tools/day-summary.test.ts tests/server/agent/tools/update-past-session.test.ts`
Expected: FAIL — modules don't exist.

- [ ] **Step 4: Implement `src/server/agent/tools/day-summary.ts`:**

```ts
import { Type } from '@google/genai';
import { z } from 'zod';
import { upsertDaySummary } from '@/server/db/queries';
import type { ToolDef } from '@/server/agent/types';

const Input = z
  .object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD'),
    content: z.string().min(1),
  })
  .strict();

export const writeDaySummaryTool: ToolDef = {
  name: 'write_day_summary',
  description:
    "Write (or replace) the coach's end-of-day commentary for a given date. Shown to the user on the closed-day view (/today) and in the plan calendar. ONLY call from close_day jobs. Polish markdown, short and concrete: how the day went, what it means for the plan.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      date: { type: Type.STRING, description: 'YYYY-MM-DD (the day being closed).' },
      content: { type: Type.STRING, description: 'Polish markdown commentary for the day.' },
    },
    required: ['date', 'content'],
  },
  async execute(input, ctx) {
    if (ctx.invocationContext !== 'close_day') {
      throw new Error('write_day_summary can only be called from close_day jobs');
    }
    if (!ctx.activeGoalId) throw new Error('no active goal');
    const parsed = Input.parse(input);
    await upsertDaySummary({
      userId: ctx.userId,
      goalId: ctx.activeGoalId,
      date: parsed.date,
      content: parsed.content,
    });
    return { ok: true };
  },
};
```

- [ ] **Step 5: Implement `src/server/agent/tools/update-past-session.ts`:**

```ts
import { Type } from '@google/genai';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/server/db/client';
import { planItems } from '@/server/db/schema';
import { ActualPayloadSchema } from '@/server/agent/shapes';
import { USER_TZ } from '@/lib/format';
import type { ToolDef } from '@/server/agent/types';

const Input = z
  .object({
    id: z.string().uuid('id must be a uuid'),
    status: z.enum(['done', 'skipped']),
    actual: ActualPayloadSchema.optional(),
  })
  .strict();

function todayLocalIso(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: USER_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export const updatePastSessionTool: ToolDef = {
  name: 'update_past_session',
  description:
    "Correct the recorded outcome of a past plan item so history reflects what the user actually did. Set status to 'skipped' when the user reports they did not train (this also clears any pre-filled actual), or 'done' with a corrected `actual` payload for partial/different work. Never use on future items; use update_plan_item for re-planning.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      id: { type: Type.STRING, description: 'plan_item uuid' },
      status: { type: Type.STRING, description: "'done' | 'skipped'" },
      actual: {
        type: Type.OBJECT,
        description:
          'Corrected actual payload (same shape the session logger produces). Omit to keep the stored one (done) or clear it (skipped).',
      },
    },
    required: ['id', 'status'],
  },
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal');
    const parsed = Input.parse(input);

    const rows = await db.select().from(planItems).where(eq(planItems.id, parsed.id)).limit(1);
    const existing = rows[0];
    if (!existing || existing.goalId !== ctx.activeGoalId) {
      throw new Error(`plan item not found: ${parsed.id}`);
    }
    if (existing.plannedDate > todayLocalIso()) {
      throw new Error('cannot reconcile a future plan item — use update_plan_item instead');
    }

    // skipped without an explicit actual wipes any fabricated/pre-filled log;
    // done without one keeps what the user logged.
    const actualPatch =
      parsed.actual !== undefined
        ? { actual: parsed.actual }
        : parsed.status === 'skipped'
          ? { actual: null }
          : {};

    await db
      .update(planItems)
      .set({
        status: parsed.status,
        ...actualPatch,
        completedAt:
          parsed.status === 'done' ? (existing.completedAt ?? new Date()) : null,
        updatedAt: new Date(),
      })
      .where(eq(planItems.id, parsed.id));

    return { ok: true };
  },
};
```

- [ ] **Step 6: Register both in `src/server/agent/tools/index.ts`:** add imports and insert into `allTools` after `getRecentSessionsTool`:

```ts
import { updatePastSessionTool } from './update-past-session';
import { writeDaySummaryTool } from './day-summary';
```
```ts
  getRecentSessionsTool,
  updatePastSessionTool,
  // Day summaries
  writeDaySummaryTool,
```

- [ ] **Step 7: Update the close-day prompt** in `src/server/jobs/prompts.ts` — replace the `'Twoje zadanie:'` list in `buildCloseDayPrompt` with:

```ts
    'Twoje zadanie:',
    '1. **Uzgodnij historię dnia.** Porównaj zapisane `actual` i status każdego elementu z tym, co użytkownik faktycznie napisał (notatki!). Jeśli użytkownik NIE trenował — wywołaj `update_past_session` ze statusem `skipped` (to czyści sfabrykowany log). Jeśli zrobił mniej/inaczej — popraw `actual` tym samym narzędziem. Historia ma mówić prawdę.',
    '2. Podsumuj dzień — co poszło zgodnie z planem, co nie, jakie były niespodzianki. Zapisz to podsumowanie w notatniku (workbook_rewrite lub workbook_edit), z datą `## ' + date + '`.',
    '3. Zapisz krótki komentarz dla użytkownika przez `write_day_summary` (date: ' + date + '). Zobaczy go w widoku dnia i w kalendarzu — 2-4 zdania, konkretnie.',
    '4. Jeśli warto — zdefiniuj nowy wykres lub zaktualizuj istniejący (chart_define / chart_update).',
    '5. **Zaplanuj jutro** poprzez wywołania `add_plan_item` na datę następnego dnia. Pamiętaj o filozofii: szczegółowy plan na jutro, ogólny zarys na dalsze dni. Nie planuj na 7+ dni do przodu w szczegółach.',
    '6. Na koniec wywołaj `proactive_chat_message` z krótkim podsumowaniem dnia + zapowiedzią jutra. To jest jedyny sposób żebyś dotarł do użytkownika z tego kontekstu.',
    '7. Nie zadawaj pytań przez formularz. Jeśli musisz coś dopytać — zrób to przez proactive_chat_message.',
```

Check `tests/server/jobs/prompts.test.ts` — if it asserts on the old numbered list, update those assertions to match.

- [ ] **Step 8: Update `src/server/agent/prompts/system.en.md`:**

In the `close_day` context bullet (line 82), after "(a) write a dated summary into the workbook", extend the sequence — insert before (a):

> first reconcile each plan item's recorded status/actual with what the user reported via `update_past_session` (user says they skipped → status `skipped`, which clears the log);

and after the chart step add:

> also store a short user-facing day commentary via `write_day_summary` — it renders on the closed-day view and the calendar;

In the `# Tools` section (around line 141-175), add after the `get_recent_sessions` entry:

```md
- `update_past_session(id, status, actual?)` — correct the recorded outcome of a PAST plan item (`status ∈ {done, skipped}`; omit `actual` to keep it for done / clear it for skipped). History must reflect what the user actually did. Never use on future items.
- `write_day_summary(date, content)` — store the coach's end-of-day commentary (Polish markdown) for `date`. ONLY from `close_day` context. Rendered on the closed-day view and the plan calendar.
```

- [ ] **Step 9: Add tool labels to `messages/pl.json`** under `Chat.toolLabels` (before `"fallback"`):

```json
  "update_past_session": "Koryguję historię",
  "write_day_summary": "Piszę podsumowanie dnia",
```

- [ ] **Step 10: Run tests + type-check**

Run: `pnpm test && pnpm exec tsc --noEmit`
Expected: PASS (the full suite — prompts tests may have needed the Step 7 adjustment).

- [ ] **Step 11: Commit**

```bash
git add src/server/agent/tools/ src/server/jobs/prompts.ts src/server/agent/prompts/system.en.md messages/pl.json tests/server/agent/tools/ tests/server/jobs/prompts.test.ts
git commit -m "agent: update_past_session + write_day_summary tools; close_day reconciles history"
```

---

### Task 5: Combined CTA makes ONE call; client adopts the returned job

**Files:**
- Modify: `src/ui/today/useCloseDay.ts`
- Modify: `src/ui/today/TodayList.tsx`
- Test: `tests/ui/today/TodayClient.test.tsx`

- [ ] **Step 1: Update tests in `tests/ui/today/TodayClient.test.tsx`:**

In the `beforeEach` fetch stub, make `/api/sessions` POST return a job id: `return okJson({ ok: true, job_id: 'close-job-1' });`

Replace the test `'last planned item shows the combined CTA: save then close, drawer opens'` body:

```ts
  it('combined CTA: single POST with close_day flag, drawer opens on the returned job', async () => {
    render(withIntl(<TodayClient items={[plannedItem]} today="2026-06-11" />));
    fireEvent.click(screen.getByRole('button', { name: 'Zapisz i zamknij dzień' }));
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('drawer:close-job-1'));
    const calls = vi.mocked(fetch).mock.calls.map(([u, i]) => `${(i as RequestInit)?.method} ${u}`);
    expect(calls).toEqual(['POST /api/sessions']);
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0]![1]!.body as string) as Record<string, unknown>;
    expect(body.close_day).toBe(true);
  });
```

Replace `'combined CTA starts a FRESH close job even when one was already started via the card'` with:

```ts
  it('combined CTA adopts the new job id even when a close was already started via the card', async () => {
    render(withIntl(<TodayClient items={[plannedItem]} today="2026-06-11" />));
    fireEvent.click(screen.getByRole('button', { name: 'Zamknij dzień' }));
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('drawer:job-abc'));

    fireEvent.click(screen.getByRole('button', { name: 'Zapisz i zamknij dzień' }));
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('drawer:close-job-1'));
  });
```

NOTE: this test renders both the card and the combined CTA at once — it will be adjusted again in Task 6 when the card hides for single-planned-item days. For THIS task keep `TodayClient` rendering the card unconditionally.

Also update `'secondary link saves without closing'` — body must not contain the flag:

```ts
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0]![1]!.body as string) as Record<string, unknown>;
    expect(body).not.toHaveProperty('close_day');
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm test tests/ui/today/TodayClient.test.tsx`
Expected: FAIL — two fetches still happen, no `close_day` in body.

- [ ] **Step 3: Implement.** In `src/ui/today/useCloseDay.ts`: drop the `force` option, add `adopt`:

```ts
export type CloseDayState = {
  jobId: string | null;
  busy: boolean;
  error: string | null;
  drawerOpen: boolean;
  start: (date: string) => Promise<void>;
  // Adopt a close-day job someone else started (combined save+close response,
  // or a running job discovered via polling after a reload).
  adopt: (jobId: string, opts?: { open?: boolean }) => void;
  openDrawer: () => void;
  closeDrawer: () => void;
};
```

In the hook: remove the `opts` param from `start` (a bare `start` while a job exists still just re-opens the drawer), and add:

```ts
  const adopt = (id: string, opts?: { open?: boolean }) => {
    setJobId(id);
    if (opts?.open !== false) setDrawerOpen(true);
  };
```

Return `adopt` from the hook.

In `src/ui/today/TodayList.tsx`, replace the `log` function's fetch + tail:

```ts
  const log = async (planItemId: string, actual: ActualPayload, andClose: boolean) => {
    // Finalization supersedes any in-flight draft PATCH for this item — abort it so
    // a slow draft can't clobber the just-finalized actual (and its 409 is swallowed).
    draftAborts.current[planItemId]?.abort();
    let resp: Response;
    try {
      resp = await fetch('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          plan_item_id: planItemId,
          actual,
          ...(andClose ? { close_day: true } : {}),
        }),
      });
    } catch (err) {
      // eslint-disable-next-line no-alert
      alert(t('saveError') + ': ' + (err instanceof Error ? err.message : String(err)));
      return;
    }
    if (!resp.ok) {
      // eslint-disable-next-line no-alert
      alert(t('saveError') + ': ' + (await resp.text()));
      return;
    }
    // The server enqueued close_day atomically with the save — adopt its job id
    // so the drawer streams the right run.
    if (andClose && closeDay) {
      const data = (await resp.json()) as { job_id?: string | null };
      if (data.job_id) closeDay.adopt(data.job_id);
      // eslint-disable-next-line no-alert
      else alert(t('saveError') + ': missing job_id');
    }
    router.refresh();
  };
```

- [ ] **Step 4: Run tests + type-check**

Run: `pnpm test tests/ui/today/ && pnpm exec tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/ui/today/useCloseDay.ts src/ui/today/TodayList.tsx tests/ui/today/TodayClient.test.tsx
git commit -m "today: combined save+close is a single request; client adopts server job id"
```

---

### Task 6: `CloseDayBanner` shell; hide the card on single-session days; banner-styled combined CTA

**Files:**
- Create: `src/ui/today/CloseDayBanner.tsx`
- Modify: `src/ui/today/CloseDayCard.tsx`, `src/ui/today/SessionLogger.tsx`, `src/ui/today/TodayClient.tsx`
- Test: `tests/ui/today/TodayClient.test.tsx`

- [ ] **Step 1: Write failing tests** (add to `TodayClient.test.tsx`):

```ts
  it('hides the standalone card when exactly one planned item shows the combined CTA', () => {
    render(withIntl(<TodayClient items={[plannedItem]} today="2026-06-11" />));
    expect(screen.queryByRole('button', { name: 'Zamknij dzień' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Zapisz i zamknij dzień' })).toBeInTheDocument();
    // The combined CTA carries the banner copy.
    expect(screen.getByText('Niech trener podsumuje dzień i zaplanuje jutro.')).toBeInTheDocument();
  });

  it('keeps the standalone card with multiple planned items', () => {
    const second: PlanItemRow = { ...plannedItem, id: 'b1b2c3d4-1111-4222-8333-444455556666' };
    render(withIntl(<TodayClient items={[plannedItem, second]} today="2026-06-11" />));
    expect(screen.getByRole('button', { name: 'Zamknij dzień' })).toBeInTheDocument();
  });

  it('keeps the standalone card when nothing is planned (rest day close)', () => {
    render(withIntl(<TodayClient items={[]} today="2026-06-11" />));
    expect(screen.getByRole('button', { name: 'Zamknij dzień' })).toBeInTheDocument();
  });
```

The Task 5 test `'combined CTA adopts the new job id even when a close was already started via the card'` now conflicts (card no longer renders alongside the combined CTA) — rewrite it to start the first job via a two-planned-items render, or simpler: DELETE it and rely on the adopt-path assertion in the single-call test. Delete it.

- [ ] **Step 2: Run to verify failure**

Run: `pnpm test tests/ui/today/TodayClient.test.tsx`
Expected: new tests FAIL (card always renders; no banner copy on the CTA).

- [ ] **Step 3: Create `src/ui/today/CloseDayBanner.tsx`** (presentational shell shared by the card and the combined CTA):

```tsx
'use client';

import { Sparkles } from 'lucide-react';
import type { ReactNode } from 'react';

// The gold close-day shell: ★ title + subtitle on the left, primary action on the
// right, optional footer row (errors, the save-only link).
export function CloseDayBanner({
  title,
  subtitle,
  action,
  footer,
}: {
  title: string;
  subtitle: string;
  action: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <article className="rounded-lg border border-amber-500/40 bg-[#221b0a] shadow-lg shadow-black/50 p-3 flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="size-5 text-amber-300" aria-hidden />
          <div className="flex flex-col">
            <p className="text-sm font-semibold text-amber-100">{title}</p>
            <p className="text-xs text-amber-200/70">{subtitle}</p>
          </div>
        </div>
        {action}
      </div>
      {footer}
    </article>
  );
}
```

- [ ] **Step 4: Rewrite `src/ui/today/CloseDayCard.tsx` on top of it:**

```tsx
'use client';

import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { CloseDayBanner } from './CloseDayBanner';
import type { CloseDayState } from './useCloseDay';

export function CloseDayCard({ today, closeDay }: { today: string; closeDay: CloseDayState }) {
  const t = useTranslations('CloseDay');
  // Deliberately NOT sticky: a pinned card floats over the session logger while
  // scrolling (second-playtest item 2). It sits after the logger instead — the
  // user ends up here anyway after "Zapisz sesję".
  return (
    <CloseDayBanner
      title={t('cardTitle')}
      subtitle={t('cardSubtitle')}
      action={
        closeDay.jobId ? (
          <Button type="button" onClick={closeDay.openDrawer} className="bg-amber-500/30 hover:bg-amber-500/40">
            {t('openExisting')}
          </Button>
        ) : (
          <Button
            type="button"
            onClick={() => void closeDay.start(today)}
            disabled={closeDay.busy}
            className="bg-amber-500/30 hover:bg-amber-500/40"
          >
            {closeDay.busy ? t('starting') : t('start')}
          </Button>
        )
      }
      footer={
        closeDay.error ? (
          <p role="alert" className="text-xs text-rose-300 border border-rose-500/30 bg-rose-500/10 rounded px-2 py-1">
            {closeDay.error}
          </p>
        ) : undefined
      }
    />
  );
}
```

- [ ] **Step 5: Banner-style the combined CTA in `src/ui/today/SessionLogger.tsx`.** Add imports:

```tsx
import { CloseDayBanner } from './CloseDayBanner';
```

and `const tClose = useTranslations('CloseDay');` next to the existing `t`. Replace the footer block (the final `<div className="flex flex-col items-end gap-1.5">...</div>`):

```tsx
      {saveAndClose ? (
        <CloseDayBanner
          title={tClose('cardTitle')}
          subtitle={tClose('cardSubtitle')}
          action={
            <Button onClick={() => submit(true)} disabled={busy} className="bg-amber-500/30 hover:bg-amber-500/40">
              {busy ? t('saving') : t('saveAndClose')}
            </Button>
          }
          footer={
            <button
              type="button"
              onClick={() => submit(false)}
              disabled={busy}
              className="text-xs text-neutral-500 hover:text-neutral-300 self-end"
            >
              {t('saveOnly')}
            </button>
          }
        />
      ) : (
        <div className="flex flex-col items-end gap-1.5">
          <Button onClick={() => submit(false)} disabled={busy}>
            {busy ? t('saving') : t('save')}
          </Button>
        </div>
      )}
```

- [ ] **Step 6: Hide the card in `src/ui/today/TodayClient.tsx`** when the combined CTA owns the close:

```tsx
export function TodayClient({ items, videos, today, isAdmin }: { ... }) {
  const closeDay = useCloseDay();
  // Exactly one planned item → the session logger's combined CTA is the close
  // surface; a second gold banner would be the three-buttons confusion again.
  const plannedCount = items.filter((i) => i.status === 'planned').length;
  const showCard = plannedCount !== 1;
  return (
    <>
      <TodayList items={items} videos={videos} today={today} closeDay={closeDay} isAdmin={isAdmin} />
      {showCard && <CloseDayCard today={today} closeDay={closeDay} />}
      {closeDay.drawerOpen && closeDay.jobId && (
        <CloseDayDrawer jobId={closeDay.jobId} onClose={closeDay.closeDrawer} />
      )}
    </>
  );
}
```

- [ ] **Step 7: Run tests + type-check**

Run: `pnpm test tests/ui/today/ && pnpm exec tsc --noEmit`
Expected: PASS (including SessionLogger tests — if any asserted on the old footer DOM, adjust them to the new structure, the button labels are unchanged).

- [ ] **Step 8: Commit**

```bash
git add src/ui/today/ tests/ui/today/
git commit -m "today: shared CloseDayBanner; single close CTA on single-session days"
```

---

### Task 7: Closed-day read-only today view

**Files:**
- Create: `src/ui/today/SessionReadonly.tsx`
- Modify: `src/app/(app)/today/page.tsx`, `src/ui/today/TodayClient.tsx`, `src/ui/today/PlanItemCard.tsx`, `src/ui/today/index.ts` (if it re-exports), `messages/pl.json`
- Test: `tests/ui/today/SessionReadonly.test.tsx`

- [ ] **Step 1: Add i18n keys** to `messages/pl.json` → `Today`:

```json
  "summaryTitle": "Komentarz trenera",
  "skippedSession": "Pominięte — nie trenowano",
  "skippedExercise": "pominięte",
  "feltLabel": "Samopoczucie",
  "durationLabel": "Czas",
  "noActual": "Brak zapisanych danych."
```

- [ ] **Step 2: Write failing test** `tests/ui/today/SessionReadonly.test.tsx`:

```tsx
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { SessionReadonly } from '@/ui/today/SessionReadonly';
import type { ActualPayload } from '@/server/agent/shapes';

const actual: ActualPayload = {
  blocks: [
    {
      name: 'Główna praca',
      exercises: [
        { exercise_name: 'podciąganie', sets: [{ reps: 5, weight_kg: 10, rpe: 8 }, { reps: 4 }] },
        { exercise_name: 'hollow body hold', sets: [], skipped: true },
      ],
    },
  ],
  felt: 'good',
  duration_min: 40,
  user_notes: 'Ciężko, ale poszło.',
};

function withIntl(node: React.ReactNode) {
  return <NextIntlClientProvider locale="pl" messages={messages}>{node}</NextIntlClientProvider>;
}

describe('SessionReadonly', () => {
  it('renders sets, skipped exercises, duration and notes', () => {
    render(withIntl(<SessionReadonly actual={actual} />));
    expect(screen.getByText('podciąganie')).toBeInTheDocument();
    expect(screen.getByText(/5 powt\./)).toBeInTheDocument();
    expect(screen.getByText(/10 kg/)).toBeInTheDocument();
    expect(screen.getByText('pominięte')).toBeInTheDocument();
    expect(screen.getByText(/40 min/)).toBeInTheDocument();
    expect(screen.getByText('Ciężko, ale poszło.')).toBeInTheDocument();
  });
});
```

- [ ] **Step 3: Run to verify failure**

Run: `pnpm test tests/ui/today/SessionReadonly.test.tsx`
Expected: FAIL — module doesn't exist.

- [ ] **Step 4: Implement `src/ui/today/SessionReadonly.tsx`.** Before writing, check `src/ui/today/MoodPicker.tsx` for its mood-emoji mapping and reuse the same emojis for `felt`:

```tsx
'use client';

import { useTranslations } from 'next-intl';
import { formatDuration, formatDistance } from '@/lib/format';
import type { ActualPayload } from '@/server/agent/shapes';

// Mirrors MoodPicker's emoji set — check that file and keep them identical.
const FELT_EMOJI: Record<string, string> = { great: '😄', good: '🙂', meh: '😕', bad: '😣' };

type SetLike = {
  reps?: number;
  weight_kg?: number;
  rpe?: number;
  duration_sec?: number;
  distance_m?: number;
  notes?: string;
};

function describeSet(s: SetLike, repsUnit: string): string {
  const parts: string[] = [];
  if (s.reps !== undefined) parts.push(`${s.reps} ${repsUnit}`);
  if (s.weight_kg !== undefined) parts.push(`${s.weight_kg} kg`);
  if (s.rpe !== undefined) parts.push(`RPE ${s.rpe}`);
  if (s.duration_sec !== undefined) parts.push(formatDuration(s.duration_sec));
  if (s.distance_m !== undefined) parts.push(formatDistance(s.distance_m));
  if (s.notes) parts.push(s.notes);
  return parts.join(' · ');
}

export function SessionReadonly({ actual }: { actual: ActualPayload }) {
  const t = useTranslations('Today');
  return (
    <div className="flex flex-col gap-3">
      {actual.blocks.map((b, bIdx) => (
        <div key={`${b.name}-${bIdx}`} className="flex flex-col gap-1">
          <h3 className="text-xs uppercase tracking-wider text-neutral-400">{b.name}</h3>
          {b.exercises.map((ex, eIdx) => (
            <div key={`${ex.exercise_name}-${eIdx}`} className="flex flex-col gap-0.5">
              <div className="flex items-baseline justify-between gap-2 text-sm">
                <span>{ex.exercise_name}</span>
                {ex.skipped && (
                  <span className="text-xs text-neutral-500">{t('skippedExercise')}</span>
                )}
              </div>
              {!ex.skipped &&
                ex.sets.map((s, sIdx) => (
                  <p key={sIdx} className="text-xs text-neutral-400 pl-3">
                    #{sIdx + 1} {describeSet(s, t('colReps'))}
                  </p>
                ))}
              {ex.notes && <p className="text-xs text-neutral-500 italic pl-3">{ex.notes}</p>}
            </div>
          ))}
        </div>
      ))}
      <div className="flex items-center gap-4 text-xs text-neutral-400">
        {actual.felt && (
          <span>
            {t('feltLabel')}: {FELT_EMOJI[actual.felt] ?? actual.felt}
          </span>
        )}
        {actual.duration_min !== undefined && (
          <span>
            {t('durationLabel')}: {actual.duration_min} min
          </span>
        )}
      </div>
      {actual.user_notes && (
        <p className="text-sm text-neutral-300 whitespace-pre-wrap">{actual.user_notes}</p>
      )}
    </div>
  );
}
```

- [ ] **Step 5: Pass real data through.** In `src/app/(app)/today/page.tsx`:

- Import `getDaySummary` from `@/server/db/queries`.
- Change the items mapping to always pass `actual`:
  ```ts
  actual: r.actual as ActualPayload | null,
  ```
  (the draft-vs-final distinction is handled by `PlanItemCard`: the logger only renders for `status === 'planned'`).
- Fetch the summary and pass it down:
  ```ts
  const summary = await getDaySummary(activeGoalId, todayIso);
  ```
  ```tsx
  <TodayClient items={items} videos={videos} today={todayIso} isAdmin={isAdminEmail(email)} daySummary={summary?.content ?? null} />
  ```

- [ ] **Step 6: Render the closed state.** `src/ui/today/TodayClient.tsx`:

```tsx
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useTranslations } from 'next-intl';
```

```tsx
export function TodayClient({
  items,
  videos,
  today,
  isAdmin,
  daySummary,
}: {
  items: PlanItemRow[];
  videos?: Record<string, ExerciseVideoInfo>;
  today: string;
  isAdmin?: boolean;
  daySummary?: string | null;
}) {
  const t = useTranslations('Today');
  const closeDay = useCloseDay();
  const plannedCount = items.filter((i) => i.status === 'planned').length;
  // A stored summary means the trainer already closed this day — read-only mode,
  // no close CTAs at all.
  const dayClosed = Boolean(daySummary);
  const showCard = !dayClosed && plannedCount !== 1;
  return (
    <>
      {daySummary && (
        <article className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 flex flex-col gap-1">
          <p className="text-xs uppercase tracking-wider text-amber-300">{t('summaryTitle')}</p>
          <div className="text-sm text-neutral-200 whitespace-pre-wrap flex flex-col gap-2 [&_ol]:list-decimal [&_ul]:list-disc [&_ol]:pl-5 [&_ul]:pl-5">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{daySummary}</ReactMarkdown>
          </div>
        </article>
      )}
      <TodayList items={items} videos={videos} today={today} closeDay={dayClosed ? undefined : closeDay} isAdmin={isAdmin} />
      {showCard && <CloseDayCard today={today} closeDay={closeDay} />}
      {closeDay.drawerOpen && closeDay.jobId && (
        <CloseDayDrawer jobId={closeDay.jobId} onClose={closeDay.closeDrawer} />
      )}
    </>
  );
}
```

(`closeDay={undefined}` on a closed day removes the combined CTA inside the logger via the existing `saveAndClose={!!closeDay && ...}` condition.)

- [ ] **Step 7: Read-only done/skipped cards.** `src/ui/today/PlanItemCard.tsx`:

```tsx
import { SessionReadonly } from './SessionReadonly';
```

```tsx
  const isDone = item.status === 'done';
  const isSkipped = item.status === 'skipped';
```

Header status glyph: `{isDone ? '✓' : isSkipped ? '—' : item.type}`.
Logger condition becomes `expanded && !isDone && !isSkipped`. Replace the done-state paragraph:

```tsx
      {expanded && isDone && (
        item.actual ? <SessionReadonly actual={item.actual} /> : <p className="text-sm text-neutral-400">{t('noActual')}</p>
      )}
      {expanded && isSkipped && (
        <p className="text-sm text-neutral-500">{t('skippedSession')}</p>
      )}
```

Also default skipped cards collapsed is fine (`useState(item.status === 'planned')` already does that).

- [ ] **Step 8: Add a closed-day test** to `TodayClient.test.tsx`:

```ts
  it('closed day: renders the trainer summary, no close CTAs, sessions read-only', () => {
    const doneItem: PlanItemRow = {
      ...plannedItem,
      status: 'done',
      actual: { blocks: [{ name: 'Główna praca', exercises: [{ exercise_name: 'podciąganie', sets: [{ reps: 5 }] }] }] },
    };
    render(withIntl(<TodayClient items={[doneItem]} today="2026-06-11" daySummary="**Dobry dzień!** Jutro luźniej." />));
    expect(screen.getByText('Komentarz trenera')).toBeInTheDocument();
    expect(screen.getByText('Dobry dzień!')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Zamknij dzień' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Zapisz i zamknij dzień' })).not.toBeInTheDocument();
  });
```

- [ ] **Step 9: Run tests + type-check**

Run: `pnpm test tests/ui/today/ && pnpm exec tsc --noEmit`
Expected: PASS.

- [ ] **Step 10: Commit**

```bash
git add src/ui/today/ src/app/\(app\)/today/page.tsx messages/pl.json tests/ui/today/
git commit -m "today: read-only closed-day view with trainer day summary"
```

---

### Task 8: Calendar shows what actually happened + day summary

**Files:**
- Modify: `src/app/(app)/plan/page.tsx`, `src/ui/plan/PlanWeekGrid.tsx`, `src/ui/plan/PlanDayDrawer.tsx`, `src/ui/plan/PlanItemReadonly.tsx`, `messages/pl.json`
- Test: `tests/ui/plan/PlanItemReadonly.test.tsx` (create or extend an existing plan test file — check `tests/ui/plan/` first and follow its pattern)

- [ ] **Step 1: i18n keys** in `messages/pl.json` → `Plan`:

```json
  "actualHeader": "Wykonane",
  "skippedNote": "Pominięte — nie trenowano",
  "daySummaryTitle": "Komentarz trenera"
```

- [ ] **Step 2: Write failing test** (new `tests/ui/plan/PlanItemReadonly.test.tsx`, mirroring the `withIntl` helper from the today tests):

```tsx
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { PlanItemReadonly } from '@/ui/plan/PlanItemReadonly';

const base = {
  id: 'x',
  type: 'work',
  planned: {
    title: 'Trening C',
    blocks: [{ name: 'Main', exercises: [{ exercise_name: 'podciąganie', target: { sets: 3, reps: 8 } }] }],
    estimated_duration_min: 45,
  },
};

function withIntl(node: React.ReactNode) {
  return <NextIntlClientProvider locale="pl" messages={messages}>{node}</NextIntlClientProvider>;
}

describe('PlanItemReadonly', () => {
  it('renders the actual section for done items', () => {
    render(
      withIntl(
        <PlanItemReadonly
          item={{
            ...base,
            status: 'done',
            actual: { blocks: [{ name: 'Main', exercises: [{ exercise_name: 'podciąganie', sets: [{ reps: 8 }, { reps: 6 }] }] }] },
          }}
        />,
      ),
    );
    expect(screen.getByText('Wykonane')).toBeInTheDocument();
    expect(screen.getByText(/#2 6 powt\./)).toBeInTheDocument();
  });

  it('renders the skipped note for skipped items without actual', () => {
    render(withIntl(<PlanItemReadonly item={{ ...base, status: 'skipped', actual: null }} />));
    expect(screen.getByText('Pominięte — nie trenowano')).toBeInTheDocument();
    expect(screen.queryByText('Wykonane')).not.toBeInTheDocument();
  });
});
```

- [ ] **Step 3: Run to verify failure**

Run: `pnpm test tests/ui/plan/PlanItemReadonly.test.tsx`
Expected: FAIL.

- [ ] **Step 4: Implement.**

`src/ui/plan/PlanItemReadonly.tsx` — extend the row type and render:

```ts
import { SessionReadonly } from '@/ui/today/SessionReadonly';
import type { PlannedPayload, ActualPayload } from '@/server/agent/shapes';

export type PlanItemReadonlyRow = {
  id: string;
  type: string;
  status: string;
  planned: PlannedPayload;
  actual?: ActualPayload | null;
};
```

Inside the expanded block, after the planned blocks list, append:

```tsx
          {item.status === 'skipped' && !item.actual && (
            <p className="text-xs text-neutral-500">{t('skippedNote')}</p>
          )}
          {(item.status === 'done' || item.status === 'skipped') && item.actual && (
            <div className="rounded-lg border border-emerald-700/30 bg-emerald-500/5 p-2 flex flex-col gap-1">
              <p className="text-[10px] uppercase text-emerald-300">{t('actualHeader')}</p>
              <SessionReadonly actual={item.actual} />
            </div>
          )}
```

(`SessionReadonly` uses the `Today` namespace internally — that's fine, both namespaces are in the single `pl.json` bundle that tests and the app load.)

`src/app/(app)/plan/page.tsx` — pass `actual` and summaries:

```ts
import { listDaySummaries } from '@/server/db/queries';
import type { PlannedPayload, ActualPayload } from '@/server/agent/shapes';
```
```ts
  const items: PlanGridItem[] = rows.map((r) => ({
    id: r.id,
    plannedDate: r.plannedDate,
    type: r.type,
    status: r.status,
    planned: r.planned as PlannedPayload,
    actual: r.actual as ActualPayload | null,
  }));

  const summaries = await listDaySummaries(activeGoalId, start, end);
  const summariesByDate: Record<string, string> = Object.fromEntries(
    summaries.map((s) => [s.date, s.content]),
  );
```
```tsx
      <PlanWeekGrid today={today} weeks={WEEKS_TOTAL} weeksBefore={WEEKS_BEFORE} items={items} summariesByDate={summariesByDate} />
```

`src/ui/plan/PlanWeekGrid.tsx` — add `actual?: ActualPayload | null` to `PlanGridItem` (import the type), accept `summariesByDate?: Record<string, string>`, include `actual: it.actual ?? null` in the `drawerItems` mapping, and pass `summary={selectedDate ? summariesByDate?.[selectedDate] : undefined}` to `PlanDayDrawer`.

`src/ui/plan/PlanDayDrawer.tsx` — accept and render the summary above the items:

```tsx
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
```
```tsx
export function PlanDayDrawer({ date, items, summary, onClose }: { date: string; items: PlanItemReadonlyRow[]; summary?: string; onClose: () => void }) {
  const t = useTranslations('Plan');
  return (
    <Modal ariaLabel={t('dayDetail')} headerTitle={date} closeLabel={t('close')} onClose={onClose}>
      <div className="flex flex-col gap-2">
        {summary && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-2 flex flex-col gap-1">
            <p className="text-[10px] uppercase tracking-wider text-amber-300">{t('daySummaryTitle')}</p>
            <div className="text-xs text-neutral-200 whitespace-pre-wrap flex flex-col gap-2 [&_ol]:list-decimal [&_ul]:list-disc [&_ol]:pl-5 [&_ul]:pl-5">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{summary}</ReactMarkdown>
            </div>
          </div>
        )}
        {items.length === 0 ? (
          <p className="text-sm text-neutral-500">{t('noItems')}</p>
        ) : (
          items.map((it) => <PlanItemReadonly key={it.id} item={it} />)
        )}
      </div>
    </Modal>
  );
}
```

- [ ] **Step 5: Run tests + type-check**

Run: `pnpm test tests/ui/plan/ tests/ui/today/ && pnpm exec tsc --noEmit`
Expected: PASS (fix any existing PlanWeekGrid/PlanDayDrawer tests that pass props positionally).

- [ ] **Step 6: Commit**

```bash
git add src/ui/plan/ src/app/\(app\)/plan/page.tsx messages/pl.json tests/ui/plan/
git commit -m "plan: calendar renders actual outcomes and the day summary"
```

---

### Task 9: Chat timestamps (date dividers + HH:MM)

**Files:**
- Create: `src/ui/chat/timeFormat.ts`
- Modify: `src/app/(app)/chat/page.tsx`, `src/ui/chat/chatClient.ts`, `src/ui/chat/useChatStream.ts`, `src/ui/chat/ChatThread.tsx`, `src/ui/chat/Message.tsx`
- Test: `tests/ui/chat/ChatThread.timestamps.test.tsx` (check `tests/ui/chat/` for an existing pattern/helper first)

- [ ] **Step 1: Write failing test** `tests/ui/chat/ChatThread.timestamps.test.tsx`:

```tsx
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { ChatThread } from '@/ui/chat/ChatThread';
import type { ChatItem } from '@/ui/chat/chatClient';

const items: ChatItem[] = [
  { kind: 'user', text: 'hej', createdAt: '2026-06-11T18:25:00.000Z' },
  { kind: 'assistant', text: 'cześć', toolChips: [], createdAt: '2026-06-11T18:26:00.000Z' },
  { kind: 'user', text: 'dzień dobry', createdAt: '2026-06-12T06:05:00.000Z' },
];

describe('chat timestamps', () => {
  it('renders a date divider on day change and HH:MM per message (Europe/Warsaw)', () => {
    render(
      <NextIntlClientProvider locale="pl" messages={messages}>
        <ChatThread items={items} busy={false} onSubmitForm={vi.fn()} />
      </NextIntlClientProvider>,
    );
    // 18:25 UTC = 20:25 in Europe/Warsaw (CEST)
    expect(screen.getByText('20:25')).toBeInTheDocument();
    expect(screen.getByText('08:05')).toBeInTheDocument();
    // Divider for each day present in the thread (11 and 12 June)
    expect(screen.getByText(/czwartek, 11 czerwca/i)).toBeInTheDocument();
    expect(screen.getByText(/piątek, 12 czerwca/i)).toBeInTheDocument();
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm test tests/ui/chat/ChatThread.timestamps.test.tsx`
Expected: FAIL (type error on `createdAt` / missing dividers).

- [ ] **Step 3: Implement `src/ui/chat/timeFormat.ts`:**

```ts
import { USER_TZ } from '@/lib/format';

// All chat timestamps render in the user's timezone (hardcoded Europe/Warsaw,
// same constant the agent context uses — see CLAUDE.md "Time and locale").

export function formatTimeHM(iso: string): string {
  return new Intl.DateTimeFormat('pl-PL', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: USER_TZ,
  }).format(new Date(iso));
}

export function formatDateDivider(iso: string): string {
  return new Intl.DateTimeFormat('pl-PL', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: USER_TZ,
  }).format(new Date(iso));
}

// Local-date key for grouping messages into days.
export function localDayKey(iso: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: USER_TZ,
  }).format(new Date(iso));
}
```

(First verify `src/lib/format.ts` exports `USER_TZ` — `src/server/agent/context.ts:18` imports it from there, and `formatDuration` from the same module is already used in client components, so it's client-safe.)

- [ ] **Step 4: Thread `createdAt` through.**

`src/ui/chat/chatClient.ts` — add `createdAt?: string` to BOTH `ChatItem` variants.

`src/app/(app)/chat/page.tsx` — add `createdAt: chatMessages.createdAt` to the select (line 30-35) and `createdAt: m.createdAt.toISOString()` to both mapped variants.

`src/ui/chat/useChatStream.ts` — stamp optimistic items in `send`:

```ts
    const nowIso = new Date().toISOString();
    setItems((prev) => [
      ...prev,
      { kind: 'user', text: message, formAnswers, createdAt: nowIso, ...(photoIds && photoIds.length > 0 ? { photos: photoIds.map((id) => ({ id })) } : {}) },
      { kind: 'assistant', text: '', toolChips: [], createdAt: nowIso },
    ]);
```

- [ ] **Step 5: Render.** `src/ui/chat/ChatThread.tsx` — import the formatters and wrap each item with a divider check. Replace the `items.map(...)` body:

```tsx
      {items.map((it, i) => {
        const prev = items[i - 1];
        const divider =
          it.createdAt && (!prev?.createdAt || localDayKey(prev.createdAt) !== localDayKey(it.createdAt))
            ? formatDateDivider(it.createdAt)
            : null;
        const node =
          it.kind === 'user' ? (
            <Message
              key={i}
              role="user"
              text={it.text}
              formAnswers={it.formAnswers}
              exerciseName={it.exerciseName}
              photos={it.photos}
              createdAt={it.createdAt}
            />
          ) : (
            (() => {
              // ... existing assistant IIFE unchanged, but pass createdAt={it.createdAt} to <Message>
            })()
          );
        return divider ? (
          <div key={`wrap-${i}`} className="contents">
            <div className="flex items-center gap-2 my-1">
              <span className="h-px flex-1 bg-neutral-800" />
              <span className="text-[10px] uppercase tracking-wider text-neutral-500">{divider}</span>
              <span className="h-px flex-1 bg-neutral-800" />
            </div>
            {node}
          </div>
        ) : (
          node
        );
      })}
```

(Keep the existing assistant branch logic verbatim — only add the `createdAt` prop and move the `key` handling as shown.)

`src/ui/chat/Message.tsx` — add `createdAt?: string` to props, import `formatTimeHM`, and render at the END of the bubble (after citations):

```tsx
        {createdAt && (
          <p className="text-[10px] text-neutral-500 mt-1 text-right">{formatTimeHM(createdAt)}</p>
        )}
```

(The component is memoized — a new prop is fine, memo compares it.)

- [ ] **Step 6: Run tests + type-check**

Run: `pnpm test tests/ui/chat/ && pnpm exec tsc --noEmit`
Expected: PASS, including pre-existing chat tests.

- [ ] **Step 7: Commit**

```bash
git add src/ui/chat/ src/app/\(app\)/chat/page.tsx tests/ui/chat/
git commit -m "chat: date dividers and HH:MM timestamps in Europe/Warsaw"
```

---

### Task 10: "Trener pracuje..." indicator + live proactive messages

**Files:**
- Create: `src/app/api/jobs/running/route.ts`, `src/app/api/chat/proactive/route.ts`, `src/ui/jobs/useRunningJobs.ts`
- Modify: `src/ui/chat/ChatPanel.tsx`, `src/ui/chat/useChatStream.ts`, `src/ui/today/TodayClient.tsx`, `src/ui/today/CloseDayDrawer.tsx`, `src/ui/jobs/JobEventStream.tsx`, `messages/pl.json`
- Test: `tests/server/api/jobs-running.test.ts`

- [ ] **Step 1: i18n** — add to `messages/pl.json` → `Chat`:

```json
  "trainerWorking": "Trener pracuje nad wiadomością...",
```

- [ ] **Step 2: Write failing test** `tests/server/api/jobs-running.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { authMock, rowsRef } = vi.hoisted(() => ({
  authMock: vi.fn(),
  rowsRef: { current: [] as unknown[] },
}));

vi.mock('@/server/auth', () => ({ auth: (...a: unknown[]) => authMock(...a) }));
vi.mock('@/server/db/client', () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ orderBy: () => Promise.resolve(rowsRef.current) }) }),
    }),
  },
}));

import { GET } from '@/app/api/jobs/running/route';

beforeEach(() => {
  authMock.mockReset();
  rowsRef.current = [];
});

describe('GET /api/jobs/running', () => {
  it('401 without a session', async () => {
    authMock.mockResolvedValue(null);
    const res = await GET();
    expect(res.status).toBe(401);
  });

  it('returns the running/pending coach jobs', async () => {
    authMock.mockResolvedValue({ user: { id: 'u1' } });
    rowsRef.current = [{ id: 'j1', type: 'close_day' }];
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jobs: [{ id: 'j1', type: 'close_day' }] });
  });
});
```

- [ ] **Step 3: Run to verify failure**, then implement `src/app/api/jobs/running/route.ts`:

```ts
import { and, eq, inArray } from 'drizzle-orm';
import { auth } from '@/server/auth';
import { db } from '@/server/db/client';
import { agentJobs } from '@/server/db/schema';
import { jsonError } from '@/lib/api-errors';

export const runtime = 'nodejs';

// Coach jobs only — exercise_research runs constantly in the background and would
// keep the "trainer is working" indicator lit for non-coach work.
const COACH_JOB_TYPES = ['session_review', 'close_day'];

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });

  const rows = await db
    .select({ id: agentJobs.id, type: agentJobs.type })
    .from(agentJobs)
    .where(
      and(
        eq(agentJobs.userId, session.user.id),
        inArray(agentJobs.status, ['pending', 'running']),
        inArray(agentJobs.type, COACH_JOB_TYPES),
      ),
    )
    .orderBy(agentJobs.createdAt);

  return Response.json({ jobs: rows });
}
```

- [ ] **Step 4: Implement `src/app/api/chat/proactive/route.ts`** (fetch-and-mark-read for proactive messages created after a timestamp):

```ts
import type { NextRequest } from 'next/server';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import { auth } from '@/server/auth';
import { db } from '@/server/db/client';
import { chatMessages } from '@/server/db/schema';
import { getActiveGoal, markProactiveRead } from '@/server/db/queries';
import { jsonError } from '@/lib/api-errors';

export const runtime = 'nodejs';

// The open chat panel polls this after a coach job finishes so proactive messages
// appear without a reload. Marks them read — the user is looking at the chat.
export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return jsonError(401, 'Unauthorized', { code: 'unauthorized' });
  const userId = session.user.id;

  const afterRaw = req.nextUrl.searchParams.get('after');
  const after = afterRaw ? new Date(afterRaw) : null;
  if (!after || Number.isNaN(after.getTime())) {
    return jsonError(400, 'after must be an ISO timestamp', { code: 'invalid_after' });
  }

  const active = await getActiveGoal(userId);
  const goalCond = active
    ? eq(chatMessages.goalId, active.id)
    : isNull(chatMessages.goalId);

  const rows = await db
    .select({ content: chatMessages.content, createdAt: chatMessages.createdAt })
    .from(chatMessages)
    .where(
      and(
        eq(chatMessages.userId, userId),
        eq(chatMessages.source, 'proactive'),
        gt(chatMessages.createdAt, after),
        goalCond,
      ),
    )
    .orderBy(asc(chatMessages.createdAt));

  await markProactiveRead(userId, active?.id ?? null);

  return Response.json({
    messages: rows.map((r) => ({ content: r.content, createdAt: r.createdAt.toISOString() })),
  });
}
```

- [ ] **Step 5: Implement `src/ui/jobs/useRunningJobs.ts`:**

```ts
'use client';

import { useEffect, useState } from 'react';

export type RunningJob = { id: string; type: string };

// Polls /api/jobs/running while the tab is visible. 5s is plenty: coach jobs run
// for tens of seconds and this drives a status pill, not data.
export function useRunningJobs(pollMs = 5000) {
  const [jobs, setJobs] = useState<RunningJob[]>([]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;

    async function tick() {
      if (document.visibilityState === 'visible') {
        try {
          const resp = await fetch('/api/jobs/running');
          if (resp.ok) {
            const data = (await resp.json()) as { jobs?: RunningJob[] };
            if (!cancelled) setJobs(data.jobs ?? []);
          }
        } catch {
          /* transient network failure — keep last known state */
        }
      }
      timer = setTimeout(tick, pollMs);
    }

    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [pollMs]);

  return jobs;
}
```

- [ ] **Step 6: Chat integration.** `src/ui/chat/useChatStream.ts` — add and export an append function:

```ts
  function appendProactive(msgs: { content: string; createdAt: string }[]) {
    if (msgs.length === 0) return;
    setItems((prev) => [
      ...prev,
      ...msgs.map((m) => ({
        kind: 'assistant' as const,
        text: m.content,
        toolChips: [],
        source: 'proactive' as const,
        createdAt: m.createdAt,
      })),
    ]);
  }

  return { items, busy, send, submitForm, appendProactive };
```

`src/ui/chat/ChatPanel.tsx`:

```tsx
import { useRunningJobs } from '@/ui/jobs/useRunningJobs';
```

```tsx
  const { items, busy, send, submitForm, appendProactive } = useChatStream(initial);
  const runningJobs = useRunningJobs();
  const working = runningJobs.length > 0;
  const prevWorking = useRef(false);
  // Messages created before this moment are already in `initial`.
  const lastSeenRef = useRef(new Date().toISOString());

  useEffect(() => {
    if (prevWorking.current && !working) {
      void (async () => {
        try {
          const resp = await fetch(`/api/chat/proactive?after=${encodeURIComponent(lastSeenRef.current)}`);
          if (!resp.ok) return;
          const data = (await resp.json()) as { messages?: { content: string; createdAt: string }[] };
          const msgs = data.messages ?? [];
          if (msgs.length > 0) {
            appendProactive(msgs);
            lastSeenRef.current = msgs[msgs.length - 1]!.createdAt;
          }
        } catch {
          /* next completion will retry */
        }
      })();
    }
    prevWorking.current = working;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [working]);
```

Render the pill between the scroll area and the composer (after the scroll `div`, before `<ChatComposer ...>`):

```tsx
      {working && (
        <p className="text-xs italic text-neutral-400 pl-1 pb-1 animate-pulse">{t('trainerWorking')}</p>
      )}
```

- [ ] **Step 7: Today integration.** `src/ui/jobs/JobEventStream.tsx` — add an optional completion callback:

```tsx
export function JobEventStream({ jobId, onDone }: { jobId: string; onDone?: () => void }) {
```

In `applyEvent`, where `ev.type === 'end'` sets the status, call the callback for terminal success:

```ts
      if (ev.type === 'end') {
        setStatus(ev.payload.status);
        if (ev.payload.status === 'done') onDone?.();
        return;
      }
```

(`applyEvent` is defined inside the effect — add `onDone` to the effect's dependency array, or read it via a ref to keep the stream from re-subscribing: use a ref — `const onDoneRef = useRef(onDone); onDoneRef.current = onDone;` and call `onDoneRef.current?.()`.)

`src/ui/today/CloseDayDrawer.tsx` — refresh the page when the job lands so the read-only view appears:

```tsx
'use client';

import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Modal } from '@/ui/common/Modal';
import { JobEventStream } from '@/ui/jobs/JobEventStream';

export function CloseDayDrawer({ jobId, onClose }: { jobId: string; onClose: () => void }) {
  const t = useTranslations('CloseDay');
  const router = useRouter();
  return (
    <Modal ariaLabel={t('drawerTitle')} headerTitle={t('drawerTitle')} closeLabel={t('close')} onClose={onClose}>
      <JobEventStream jobId={jobId} onDone={() => router.refresh()} />
    </Modal>
  );
}
```

(Match the existing file's actual props — read it first; only ADD the router-refresh wiring, keep header behavior as-is.)

`src/ui/today/TodayClient.tsx` — adopt a close_day job discovered by polling (survives reloads) and refresh when it finishes:

```tsx
import { useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { useRunningJobs } from '@/ui/jobs/useRunningJobs';
```

Inside the component:

```tsx
  const router = useRouter();
  const runningJobs = useRunningJobs();
  const runningClose = runningJobs.find((j) => j.type === 'close_day') ?? null;
  const hadClose = useRef(false);

  // A close_day job can outlive this component's state (page reload, other tab):
  // adopt it so the card shows "Pokaż przebieg" instead of offering a re-close.
  useEffect(() => {
    if (runningClose && !closeDay.jobId) closeDay.adopt(runningClose.id, { open: false });
  }, [runningClose, closeDay]);

  // When the close finishes, re-fetch server components → read-only closed view.
  useEffect(() => {
    if (hadClose.current && !runningClose) router.refresh();
    hadClose.current = Boolean(runningClose);
  }, [runningClose, router]);
```

- [ ] **Step 8: Existing UI tests.** `tests/ui/today/TodayClient.test.tsx` now triggers polling fetches — extend the `beforeEach` fetch stub:

```ts
      if (url === '/api/jobs/running') return okJson({ jobs: [] });
```

(And the same in any test that re-stubs fetch locally.) If chat panel tests exist that stub fetch, add the same line there.

- [ ] **Step 9: Run the full suite + type-check**

Run: `pnpm test && pnpm exec tsc --noEmit && pnpm lint`
Expected: PASS.

- [ ] **Step 10: Commit**

```bash
git add src/app/api/jobs/running/ src/app/api/chat/proactive/ src/ui/jobs/ src/ui/chat/ src/ui/today/ messages/pl.json tests/
git commit -m "jobs: running-jobs poll drives trainer-working indicator and live proactive messages"
```

---

### Task 11: Mock + e2e walkthrough updates

**Files:**
- Modify: `src/server/llm/gemini-mock.ts`, `e2e/walkthrough.spec.ts`

- [ ] **Step 1: Extend the close_day mock branch** in `src/server/llm/gemini-mock.ts` (the `lower.includes('zamykasz dzień')` branch, line ~125). Extract the date and add a `write_day_summary` call between `workbook_edit` and `add_plan_item`:

```ts
  if (lower.includes('zamykasz dzień') && !hasToolResult) {
    const closeDate = /zamykasz dzień (\d{4}-\d{2}-\d{2})/.exec(lower)?.[1] ?? '2999-01-01';
    return [
      {
        candidates: [{
          content: {
            parts: [
              { functionCall: { id: 'fc_mock_close_wb', name: 'workbook_edit', args: { find: '## Aktualny stan', replace: '## Aktualny stan\n\n[MOCK] dzień zamknięty.' } } },
              { functionCall: { id: 'fc_mock_close_summary', name: 'write_day_summary', args: { date: closeDate, content: '[MOCK] Podsumowanie dnia: solidna robota.' } } },
              { functionCall: { id: 'fc_mock_close_plan', name: 'add_plan_item', args: { date: '2999-01-01', ordinal: 0, type: 'work', planned: { title: '[MOCK] Jutro: Pull A', blocks: [{ name: 'Główna', exercises: [{ exercise_name: 'podciąganie', target: { sets: 3, reps: 5 } }] }], estimated_duration_min: 30 }, coach_notes: '[MOCK] zaplanowane przez mock.' } } },
              { functionCall: { id: 'fc_mock_close_proactive', name: 'proactive_chat_message', args: { content: '[MOCK] Dzień zamknięty. Jutro lekki Pull A. 💪' } } },
            ],
          },
        }],
        usageMetadata: { promptTokenCount: 60, candidatesTokenCount: 30 },
      },
    ];
  }
```

Update the comment block at the top of the file accordingly.

- [ ] **Step 2: Update `e2e/walkthrough.spec.ts`.**

`'close day: card triggers job and drawer streams events to done'` — after the `Zamknięto` assertion, append:

```ts
    // Closing the drawer lands on the refreshed read-only day: trainer commentary visible.
    await page.getByRole('button', { name: 'Zamknij', exact: true }).click();
    await expect(page.getByText('Komentarz trenera')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText('[MOCK] Podsumowanie dnia: solidna robota.')).toBeVisible();
    // Day closed → no close CTA remains.
    await expect(page.getByRole('button', { name: 'Zamknij dzień', exact: true })).not.toBeVisible();
```

`'finish day: ...'` — before clicking the combined CTA, assert the single-CTA rule:

```ts
    // Single planned session: the standalone gold card is gone; the combined CTA
    // carries the banner instead.
    await expect(page.getByRole('button', { name: 'Zamknij dzień', exact: true })).not.toBeVisible();
```

Add a timestamp assertion to any chat-driven test (e.g. right after the first `Narzędzie wykonane` expectation in `'close day'`):

```ts
    // Chat messages carry an HH:MM timestamp.
    await expect(page.locator('text=/^\\d{2}:\\d{2}$/').first()).toBeVisible();
```

- [ ] **Step 3: Run e2e against the dev stack.** FIRST check `.env.local` has `LLM_MOCK=true` (per CLAUDE.md — flipping it requires `docker compose -f compose.dev.yml up -d app`, not restart). The dev stack must be running (`pnpm dev:up`) and migrations applied (boot applies them — confirm `day_summaries` exists via `pnpm dev:psql -c '\d day_summaries'`).

Run: `pnpm test:e2e`
Expected: all walkthrough tests pass. A first-run flake on the session-review timing budget after a container recreate is known — rerun once before investigating.

- [ ] **Step 4: Commit**

```bash
git add src/server/llm/gemini-mock.ts e2e/walkthrough.spec.ts
git commit -m "test: e2e covers single close CTA, closed-day summary, chat timestamps"
```

---

### Task 12: Full verification, docs touch-up

- [ ] **Step 1: Full local gate**

Run: `pnpm test && pnpm exec tsc --noEmit && pnpm lint && pnpm build`
Expected: all green.

- [ ] **Step 2: Re-run e2e once more after the build sanity check** (`pnpm test:e2e`) — the suite drives the running dev stack, so a rebuild isn't needed, but confirm nothing in the final state broke it.

- [ ] **Step 3: Update `CLAUDE.md`** — in the "Testing without real auth or real Gemini" mock-pattern list, extend the close_day mock description (it now also calls `write_day_summary`). In "Architectural rules" nothing changes. Add one line to the status section is NOT needed (this is post-P4 feedback work, not a phase).

- [ ] **Step 4: Update the spec status** — `docs/superpowers/specs/2026-06-12-day-close-ux-design.md`: change `Status: approved` to `Status: implemented`.

- [ ] **Step 5: Commit**

```bash
git add CLAUDE.md docs/superpowers/specs/2026-06-12-day-close-ux-design.md
git commit -m "docs: mark day-close UX spec implemented; note richer close_day mock"
```

- [ ] **Step 6: Code review** — run `/code-review` (medium effort) on the full diff (`git diff main...HEAD` if on a branch, or the commit range). Address critical/major findings, re-run tests, re-review until clean.
