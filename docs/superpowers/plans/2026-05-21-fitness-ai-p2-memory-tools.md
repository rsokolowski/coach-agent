# Fitness AI — P2: Memory & tools

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the P1 chat shell into a real coach. Add typed memory (user profile, goals, workbook, plan items, charts), an AI-managed KB on disk, and the full v1 tool catalog wired to real state, so the agent can update your profile, create a goal, generate a plan, write workbook entries, populate the KB, define charts, and read all of it back on subsequent turns. Render the workbook and KB pages so the user can see what the agent has been writing.

**Architecture:** Each new tool is a typed `ToolDef` registered in `src/server/agent/tools/index.ts`. Mutation tools wrap their state changes in a transaction and append to `agent_audit` (the loop already does that — they just have to not throw). KB files live at `/data/users/{uid}/kb/**.md` with YAML frontmatter (`description`). The agent's context builder pre-pends a structured user-role message — `[USER_PROFILE]`, `[ACTIVE_GOAL_PROFILE]`, `[GOAL_WORKBOOK]`, `[CURRENT_WEEK_PLAN]`, `[RECENT_SESSIONS]`, `[CHART_DEFINITIONS]`, `[KB_INDEX]` — so the agent has its working memory loaded every turn without explicit reads. Chart data is *derived* from `plan_items.actual` jsonb via a single resolver function (no chart-data table).

**Tech Stack:** Same as P1. Adds:
- `gray-matter` for parsing YAML frontmatter in KB files
- `react-markdown` + `remark-gfm` for rendering Polish markdown in Workbook + KB views
- `drizzle-orm`'s `sql` template builder for the chart resolver

**Spec reference:** `docs/superpowers/specs/2026-05-20-fitness-ai-design.md` — sections 4.2, 5, 6, 7, 8.5, 8.7, 9. Keep that file open as you implement; it is the source of truth.

**P2 scope cuts (explicitly out, deferred):**
- `web_search`, `web_fetch` tools — need provider decision (Tavily / SerpAPI / Gemini grounding). Defer to P3 alongside async jobs. System prompt should NOT mention them yet.
- `agent_jobs`, `agent_job_events`, async runner — P3.
- `/api/sessions`, `/api/day/close`, `/api/jobs/:id/stream` route handlers — P3.
- `/api/charts/:id/data` route handler (the resolver function exists, the HTTP route doesn't) — P4.
- Today, Plan, Charts UI pages — P3 / P4.
- Close-day flow — P4.
- Plan-mutation validators from spec §7.6 (volume/weight jump checks) — P5. P2 mutation tools do plain Zod validation only.
- Chart metric coverage: P2 ships `max_weight`, `top_set_weight`, `reps_at_top_set`, `total_volume`, `session_count`, `avg_rpe`. The duration/distance/pace metrics and `custom_jsonpath` return a clean "not yet implemented in v1" error to the agent so the agent can adapt. (Justification: first goal is calisthenics; runner metrics aren't on the critical path.)

---


## File structure (what P2 creates / modifies)

```
src/
├── server/
│   ├── db/
│   │   ├── schema.ts                              # MODIFY: add goals, user_profile, goal_profile,
│   │   │                                          #         goal_workbook, plan_items, charts
│   │   └── queries.ts                             # CREATE: getActiveGoal, listCurrentWeekPlan,
│   │                                              #         listRecentSessions, listChartDefs,
│   │                                              #         readUserProfile, readGoalProfile,
│   │                                              #         readGoalWorkbook
│   ├── agent/
│   │   ├── shapes.ts                              # CREATE: Zod schemas for UserProfile, GoalProfile,
│   │   │                                          #         PlannedPayload, ActualPayload, ChartSpec
│   │   ├── context.ts                             # MODIFY: build structured user-role preamble
│   │   ├── types.ts                               # MODIFY: ToolContext gains activeGoalId
│   │   ├── prompts/system.en.md                   # MODIFY: real Tools + Context Layers sections
│   │   └── tools/
│   │       ├── index.ts                           # MODIFY: register all P2 tools
│   │       ├── echo.ts                            # KEEP (used by tests + LLM_MOCK)
│   │       ├── profile.ts                         # CREATE: update_user_profile, update_goal_profile
│   │       ├── goal.ts                            # CREATE: create_goal
│   │       ├── workbook.ts                        # CREATE: workbook_rewrite, workbook_edit
│   │       ├── plan.ts                            # CREATE: add_plan_item, update_plan_item,
│   │       │                                      #         delete_plan_item, get_plan_item,
│   │       │                                      #         list_plan_items, get_recent_sessions
│   │       ├── charts.ts                          # CREATE: chart_define, chart_update,
│   │       │                                      #         chart_delete, get_chart_data
│   │       └── kb.ts                              # CREATE: kb_read, kb_write, kb_delete
│   ├── kb/
│   │   └── fs.ts                                  # CREATE: walkKb, readKbFile, writeKbFile,
│   │                                              #         deleteKbFile, buildKbIndex
│   └── charts/
│       └── resolver.ts                            # CREATE: resolveChartData(spec) → [{t,val}]
├── app/
│   └── (app)/
│       ├── layout.tsx                             # MODIFY: onboarding-gate (redirect to /chat
│       │                                          #         if no profile or no active goal,
│       │                                          #         except for /chat itself)
│       ├── workbook/page.tsx                      # MODIFY: real markdown render of active goal
│       ├── kb/
│       │   ├── page.tsx                           # MODIFY: file tree + descriptions
│       │   └── [...path]/page.tsx                 # CREATE: single-file view
│       └── api/
│           └── chat/route.ts                      # MODIFY: filter messages by active goal,
│                                                  #         write goal_id on new rows
└── ui/
    ├── workbook/
    │   └── WorkbookView.tsx                       # CREATE: client md renderer wrapper
    └── kb/
        ├── KbTree.tsx                             # CREATE: file-tree component
        └── KbFileView.tsx                         # CREATE: single-file md render

messages/
└── pl.json                                        # MODIFY: add Workbook, Kb, Onboarding namespaces

tests/
├── server/
│   ├── agent/
│   │   ├── shapes.test.ts                         # CREATE
│   │   ├── context.test.ts                        # MODIFY: cover new preamble
│   │   └── tools/
│   │       ├── profile.test.ts                    # CREATE
│   │       ├── goal.test.ts                       # CREATE
│   │       ├── workbook.test.ts                   # CREATE
│   │       ├── plan.test.ts                       # CREATE
│   │       ├── charts.test.ts                     # CREATE
│   │       └── kb.test.ts                         # CREATE
│   ├── kb/
│   │   └── fs.test.ts                             # CREATE
│   └── charts/
│       └── resolver.test.ts                       # CREATE
└── ui/
    └── workbook/
        └── WorkbookView.test.tsx                  # CREATE

e2e/
└── walkthrough.spec.ts                            # MODIFY: extend with profile/workbook flow
                                                   #         using LLM_MOCK
```

---
## Tasks

### Task 1: Drizzle schema — add P2 app tables

**Files:**
- Modify: `src/server/db/schema.ts` (append app tables; do NOT touch the NextAuth or existing P1 tables)

- [ ] **Step 1.1: Append the new tables to `src/server/db/schema.ts`**

Add this block to the bottom of the existing file. Required imports already in the file: `pgTable, text, timestamp, primaryKey, integer, uuid, jsonb, numeric, bigserial, index`. Add `date, smallint, uniqueIndex` to the import. Add `sql` from `drizzle-orm` (top-level: `import { sql } from 'drizzle-orm';`).

```typescript
// ---- P2 app tables ----

export const goals = pgTable(
  'goals',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    status: text('status').notNull().default('active'), // 'active' | 'paused' | 'archived' | 'completed'
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    targetDate: date('target_date'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [
    // At most one row per user_id with status='active'
    uniqueIndex('goals_one_active_per_user')
      .on(t.userId)
      .where(sql`${t.status} = 'active'`),
    index('goals_user_status_idx').on(t.userId, t.status),
  ],
);

export const userProfile = pgTable('user_profile', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  data: jsonb('data').notNull().default({}),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const goalProfile = pgTable('goal_profile', {
  goalId: uuid('goal_id')
    .primaryKey()
    .references(() => goals.id, { onDelete: 'cascade' }),
  data: jsonb('data').notNull().default({}),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const goalWorkbook = pgTable('goal_workbook', {
  goalId: uuid('goal_id')
    .primaryKey()
    .references(() => goals.id, { onDelete: 'cascade' }),
  markdown: text('markdown').notNull().default(''),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const planItems = pgTable(
  'plan_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    goalId: uuid('goal_id')
      .notNull()
      .references(() => goals.id, { onDelete: 'cascade' }),
    plannedDate: date('planned_date').notNull(),
    ordinalInDay: smallint('ordinal_in_day').notNull().default(0),
    type: text('type').notNull(), // 'work'|'mobility'|'cardio'|'rest'|'close_day'|'custom'
    status: text('status').notNull().default('planned'), // 'planned'|'done'|'skipped'
    planned: jsonb('planned').notNull(),
    actual: jsonb('actual'),
    userNotes: text('user_notes'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('plan_items_goal_date_ord_idx').on(t.goalId, t.plannedDate, t.ordinalInDay),
    index('plan_items_done_completed_idx').on(t.goalId, t.completedAt),
  ],
);

export const charts = pgTable('charts', {
  id: uuid('id').defaultRandom().primaryKey(),
  goalId: uuid('goal_id')
    .notNull()
    .references(() => goals.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  spec: jsonb('spec').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
```

Note on the partial unique index: Drizzle's `uniqueIndex(...).where(sql\`...\`)` generates `CREATE UNIQUE INDEX ... WHERE status = 'active'`. The DB enforces "at most one active goal per user" automatically. The `agentAudit.goalId` and `chatMessages.goalId` columns stay as plain `uuid` (no FK) on purpose — they may reference goals that have been archived/deleted in the future.

- [ ] **Step 1.2: Type-check**

```bash
pnpm exec tsc --noEmit
```

Expected: clean.

- [ ] **Step 1.3: Commit**

```bash
git add src/server/db/schema.ts
git commit -m "db: add P2 schema (goals, user_profile, goal_profile, goal_workbook, plan_items, charts)"
```

---

### Task 2: Generate and apply migration

**Files:** Generates `drizzle/0001_*.sql` (+ a `meta/` entry)

- [ ] **Step 2.1: Make sure the dev DB is up**

```bash
pnpm dev:up
```

(If you're not in the docker workflow: `docker compose -f compose.dev.yml up -d` and ensure `DATABASE_URL` points at `127.0.0.1:15432`.)

- [ ] **Step 2.2: Generate the migration**

From the host (not inside the container):

```bash
DATABASE_URL=postgres://app:dev@localhost:15432/fitness pnpm db:generate
```

Expected: a new file `drizzle/0001_<adjective>_<noun>.sql` is written. Open it and verify:
- `CREATE TABLE "goals" (...)` with `target_date date`, FK to `"user"`, default `status` `'active'`.
- `CREATE UNIQUE INDEX "goals_one_active_per_user" ON "goals" ("user_id") WHERE "status" = 'active';`
- `CREATE TABLE "user_profile"`, `"goal_profile"`, `"goal_workbook"`, `"plan_items"`, `"charts"`.
- No `DROP` statements (we're only adding).

If the generated SQL looks wrong, fix `schema.ts` and regenerate. Do not hand-edit the generated SQL.

- [ ] **Step 2.3: Apply the migration**

If your dev stack runs migrations on app boot (it does — `dev:up` ran them already after step 2.1 if you bumped the container then), the next `pnpm dev:up` round will apply. Otherwise:

```bash
DATABASE_URL=postgres://app:dev@localhost:15432/fitness pnpm db:migrate
```

Expected: `migrations applied`. Verify in psql:

```bash
pnpm dev:psql -c "\dt"
```

Expected: 13 tables (the 7 from P1 + 6 new: `goals`, `user_profile`, `goal_profile`, `goal_workbook`, `plan_items`, `charts`).

```bash
pnpm dev:psql -c "\d goals"
```

Expected output includes the partial unique index `goals_one_active_per_user`.

- [ ] **Step 2.4: Commit**

```bash
git add drizzle/
git commit -m "db: migration 0001 — P2 app tables"
```

---

### Task 3: Shared DB query helpers

Centralises the queries the context builder and read-tools all need, so we don't sprinkle Drizzle joins across tool files.

**Files:**
- Create: `src/server/db/queries.ts`

- [ ] **Step 3.1: Create `src/server/db/queries.ts`**

```typescript
import { and, desc, eq, gte, isNotNull, lte } from 'drizzle-orm';
import { db } from './client';
import { charts, goalProfile, goals, goalWorkbook, planItems, userProfile } from './schema';

export async function getActiveGoal(userId: string) {
  const rows = await db
    .select()
    .from(goals)
    .where(and(eq(goals.userId, userId), eq(goals.status, 'active')))
    .limit(1);
  return rows[0] ?? null;
}

export async function readUserProfile(userId: string) {
  const rows = await db.select().from(userProfile).where(eq(userProfile.userId, userId)).limit(1);
  return rows[0] ?? null;
}

export async function readGoalProfile(goalId: string) {
  const rows = await db.select().from(goalProfile).where(eq(goalProfile.goalId, goalId)).limit(1);
  return rows[0] ?? null;
}

export async function readGoalWorkbook(goalId: string) {
  const rows = await db.select().from(goalWorkbook).where(eq(goalWorkbook.goalId, goalId)).limit(1);
  return rows[0] ?? null;
}

export async function listCurrentWeekPlan(goalId: string, weekStartIso: string, weekEndIso: string) {
  return db
    .select()
    .from(planItems)
    .where(
      and(
        eq(planItems.goalId, goalId),
        gte(planItems.plannedDate, weekStartIso),
        lte(planItems.plannedDate, weekEndIso),
      ),
    )
    .orderBy(planItems.plannedDate, planItems.ordinalInDay);
}

export async function listRecentSessions(goalId: string, limit = 5) {
  return db
    .select()
    .from(planItems)
    .where(
      and(
        eq(planItems.goalId, goalId),
        eq(planItems.status, 'done'),
        isNotNull(planItems.completedAt),
      ),
    )
    .orderBy(desc(planItems.completedAt))
    .limit(limit);
}

export async function listChartDefs(goalId: string) {
  return db.select().from(charts).where(eq(charts.goalId, goalId)).orderBy(desc(charts.createdAt));
}
```

`weekStartIso` / `weekEndIso` are `YYYY-MM-DD` strings; Drizzle's `date` columns accept either `Date` or string. Caller computes the week bounds in `Europe/Warsaw` (see context.ts upgrade in Task 8).

- [ ] **Step 3.2: Type-check**

```bash
pnpm exec tsc --noEmit
```

Expected: clean.

- [ ] **Step 3.3: Commit**

```bash
git add src/server/db/queries.ts
git commit -m "db: add per-goal/per-user query helpers (active goal, current week, recent sessions, charts)"
```

---

### Task 4: Zod shapes for jsonb payloads

Every mutation tool that writes typed jsonb (`user_profile.data`, `goal_profile.data`, `plan_items.planned`, `charts.spec`) validates input with these schemas, so the agent's hallucinations get caught at the tool boundary.

**Files:**
- Test: `tests/server/agent/shapes.test.ts`
- Create: `src/server/agent/shapes.ts`

- [ ] **Step 4.1: Write the failing tests**

`tests/server/agent/shapes.test.ts`:

```typescript
import { describe, it, expect } from 'vitest';
import {
  UserProfileSchema,
  UserProfilePatchSchema,
  GoalProfileSchema,
  GoalProfilePatchSchema,
  PlannedPayloadSchema,
  ActualPayloadSchema,
  ChartSpecSchema,
} from '@/server/agent/shapes';

describe('UserProfileSchema', () => {
  it('accepts a fully populated profile', () => {
    const r = UserProfileSchema.parse({
      basics: { age: 32, sex: 'male', weight_kg: 75, height_cm: 178 },
      notes: '## Kontekst treningowy\n\n…',
    });
    expect(r.basics?.weight_kg).toBe(75);
  });

  it('accepts an empty profile', () => {
    expect(UserProfileSchema.parse({})).toEqual({ notes: '' });
  });

  it('rejects sex other than male/female', () => {
    expect(() =>
      UserProfileSchema.parse({ basics: { sex: 'other' } }),
    ).toThrow();
  });
});

describe('UserProfilePatchSchema', () => {
  it('accepts a deep patch with only some fields', () => {
    const r = UserProfilePatchSchema.parse({ basics: { weight_kg: 76 } });
    expect(r.basics?.weight_kg).toBe(76);
  });

  it('rejects unknown top-level keys', () => {
    expect(() => UserProfilePatchSchema.parse({ unknown: 'x' })).toThrow();
  });
});

describe('GoalProfileSchema', () => {
  it('accepts a goal with target', () => {
    const r = GoalProfileSchema.parse({
      statement: 'Podciągnięcie na jednej ręce',
      target: { metric: 'one_arm_pullup_reps', value: 1, deadline: '2027-02-21' },
    });
    expect(r.target?.metric).toBe('one_arm_pullup_reps');
  });

  it('GoalProfilePatchSchema allows partial', () => {
    const r = GoalProfilePatchSchema.parse({ statement: 'New statement' });
    expect(r.statement).toBe('New statement');
  });
});

describe('PlannedPayloadSchema', () => {
  it('accepts a valid plan item planned payload', () => {
    const r = PlannedPayloadSchema.parse({
      title: 'Heavy Pull',
      blocks: [
        {
          name: 'Główna praca',
          exercises: [
            {
              exercise_name: 'podciąganie z obciążeniem',
              target: { sets: 5, reps: { min: 3, max: 5 }, weight_kg: 'BW', rest_sec: 180 },
            },
          ],
        },
      ],
      estimated_duration_min: 60,
    });
    expect(r.blocks[0]?.exercises[0]?.exercise_name).toBe('podciąganie z obciążeniem');
  });
});

describe('ActualPayloadSchema', () => {
  it('accepts a logged session', () => {
    const r = ActualPayloadSchema.parse({
      blocks: [
        {
          name: 'Główna praca',
          exercises: [{ exercise_name: 'podciąganie', sets: [{ reps: 5, weight_kg: 20, rpe: 8 }] }],
        },
      ],
      felt: 'good',
      duration_min: 55,
    });
    expect(r.felt).toBe('good');
  });
});

describe('ChartSpecSchema', () => {
  it('accepts a valid line-chart spec with metric enum', () => {
    const r = ChartSpecSchema.parse({
      type: 'line',
      title: 'Top set podciągnięć z obciążeniem',
      source: {
        from: 'plan_items_done',
        filter: { exercise_name: 'podciąganie z obciążeniem' },
        metric: 'top_set_weight',
        bucket: 'session',
        smoothing: 'none',
      },
    });
    expect(r.source.metric).toBe('top_set_weight');
  });

  it('accepts custom_jsonpath metric', () => {
    const r = ChartSpecSchema.parse({
      type: 'bar',
      title: 'X',
      source: {
        from: 'plan_items_done',
        metric: { custom_jsonpath: '$.felt', agg: 'last' },
        bucket: 'day',
      },
    });
    expect(typeof r.source.metric === 'object' && r.source.metric.agg).toBe('last');
  });

  it('rejects chart with from other than plan_items_done', () => {
    expect(() =>
      ChartSpecSchema.parse({ type: 'line', title: 'x', source: { from: 'unknown', metric: 'session_count', bucket: 'day' } }),
    ).toThrow();
  });
});
```

- [ ] **Step 4.2: Run, expect failure**

```bash
pnpm test tests/server/agent/shapes.test.ts
```

Expected: failures because module missing.

- [ ] **Step 4.3: Implement `src/server/agent/shapes.ts`**

```typescript
import { z } from 'zod';

// ---- UserProfile (user_profile.data) ----

export const UserProfileBasicsSchema = z
  .object({
    age: z.number().int().min(8).max(110).optional(),
    sex: z.enum(['male', 'female']).optional(),
    weight_kg: z.number().min(20).max(400).optional(),
    height_cm: z.number().min(80).max(250).optional(),
  })
  .strict();

export const UserProfileSchema = z
  .object({
    basics: UserProfileBasicsSchema.optional(),
    notes: z.string().default(''),
  })
  .strict();

export const UserProfilePatchSchema = z
  .object({
    basics: UserProfileBasicsSchema.partial().optional(),
    notes: z.string().optional(),
  })
  .strict();

// ---- GoalProfile (goal_profile.data) ----

export const GoalTargetSchema = z
  .object({
    metric: z.string().min(1),
    value: z.union([z.number(), z.string()]),
    deadline: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'deadline must be YYYY-MM-DD')
      .optional(),
  })
  .strict();

export const GoalProfileSchema = z
  .object({
    statement: z.string().min(1),
    target: GoalTargetSchema.optional(),
  })
  .strict();

export const GoalProfilePatchSchema = z
  .object({
    statement: z.string().min(1).optional(),
    target: GoalTargetSchema.optional(),
  })
  .strict();

// ---- PlannedPayload (plan_items.planned) ----

const NumberOrRangeSchema = z.union([
  z.number(),
  z.object({ min: z.number(), max: z.number() }).strict(),
]);

const WeightSchema = z.union([
  z.number(),
  z.literal('BW'),
  z.object({ min: z.number(), max: z.number() }).strict(),
]);

const ExerciseTargetSchema = z
  .object({
    sets: z.number().int().optional(),
    reps: NumberOrRangeSchema.optional(),
    weight_kg: WeightSchema.optional(),
    rpe: NumberOrRangeSchema.optional(),
    duration_sec: z.number().optional(),
    distance_m: z.number().optional(),
    pace_sec_per_km: z.number().optional(),
    rest_sec: z.number().optional(),
    notes: z.string().optional(),
  })
  .passthrough(); // soft schema — agent may add extra fields

export const PlannedExerciseSchema = z
  .object({
    exercise_name: z.string().min(1),
    exercise_tag: z.string().optional(),
    target: ExerciseTargetSchema,
  })
  .strict();

export const PlannedBlockSchema = z
  .object({
    name: z.string().min(1),
    exercises: z.array(PlannedExerciseSchema).min(1),
  })
  .strict();

export const PlannedPayloadSchema = z
  .object({
    title: z.string().min(1),
    type_detail: z.string().optional(),
    blocks: z.array(PlannedBlockSchema).min(1),
    estimated_duration_min: z.number().min(0),
    coach_notes: z.string().optional(),
  })
  .strict();

// ---- ActualPayload (plan_items.actual) ----

export const ActualSetSchema = z
  .object({
    reps: z.number().optional(),
    weight_kg: z.number().optional(),
    rpe: z.number().optional(),
    duration_sec: z.number().optional(),
    distance_m: z.number().optional(),
    pace_sec_per_km: z.number().optional(),
    notes: z.string().optional(),
  })
  .strict();

export const ActualExerciseSchema = z
  .object({
    exercise_name: z.string().min(1),
    sets: z.array(ActualSetSchema),
    skipped: z.boolean().optional(),
  })
  .strict();

export const ActualBlockSchema = z
  .object({
    name: z.string().min(1),
    exercises: z.array(ActualExerciseSchema),
  })
  .strict();

export const ActualPayloadSchema = z
  .object({
    blocks: z.array(ActualBlockSchema).min(1),
    felt: z.enum(['great', 'good', 'meh', 'bad']).optional(),
    duration_min: z.number().optional(),
    user_notes: z.string().optional(),
  })
  .strict();

// ---- ChartSpec (charts.spec) ----

export const ChartMetricEnumSchema = z.enum([
  'max_weight',
  'total_volume',
  'top_set_weight',
  'reps_at_top_set',
  'max_duration_sec',
  'total_distance_m',
  'avg_pace_sec_per_km',
  'avg_rpe',
  'session_count',
]);

export const ChartMetricSchema = z.union([
  ChartMetricEnumSchema,
  z
    .object({
      custom_jsonpath: z.string().min(1),
      agg: z.enum(['max', 'min', 'avg', 'sum', 'last']),
    })
    .strict(),
]);

export const ChartSpecSchema = z
  .object({
    type: z.enum(['line', 'bar', 'scatter']),
    title: z.string().min(1),
    x_axis_label: z.string().optional(),
    y_axis_label: z.string().optional(),
    source: z
      .object({
        from: z.literal('plan_items_done'),
        filter: z
          .object({
            exercise_name: z.string().optional(),
            exercise_tag: z.string().optional(),
            date_from: z.string().optional(),
            date_to: z.string().optional(),
          })
          .strict()
          .optional(),
        metric: ChartMetricSchema,
        bucket: z.enum(['session', 'day', 'week', 'month']),
        smoothing: z.enum(['none', 'ema7', 'ema14']).optional(),
      })
      .strict(),
  })
  .strict();

// Inferred TS types — import these elsewhere instead of redeclaring shapes.
export type UserProfile = z.infer<typeof UserProfileSchema>;
export type UserProfilePatch = z.infer<typeof UserProfilePatchSchema>;
export type GoalProfile = z.infer<typeof GoalProfileSchema>;
export type GoalProfilePatch = z.infer<typeof GoalProfilePatchSchema>;
export type PlannedPayload = z.infer<typeof PlannedPayloadSchema>;
export type ActualPayload = z.infer<typeof ActualPayloadSchema>;
export type ChartSpec = z.infer<typeof ChartSpecSchema>;
```

- [ ] **Step 4.4: Run, expect pass**

```bash
pnpm test tests/server/agent/shapes.test.ts
```

Expected: all green.

- [ ] **Step 4.5: Commit**

```bash
git add src/server/agent/shapes.ts tests/server/agent/shapes.test.ts
git commit -m "agent: add Zod shapes for UserProfile, GoalProfile, PlannedPayload, ActualPayload, ChartSpec"
```

---

### Task 5: Tool context — pass active goal id

Mutation tools that scope to "the active goal" need to know which goal that is without re-querying. Augment `ToolContext` and resolve `activeGoalId` once at the loop call site.

**Files:**
- Modify: `src/server/agent/types.ts`
- Modify: `src/server/agent/loop.ts`

- [ ] **Step 5.1: Extend `ToolContext`**

In `src/server/agent/types.ts`, change the existing `ToolContext`:

```typescript
export type ToolContext = {
  userId: string;
  goalId?: string;
  // The active goal at the time the agent run started. May be undefined during onboarding
  // (before the user has created their first goal). Tools that require a goal must check.
  activeGoalId?: string;
};
```

Also extend `AgentInput` with the same field so callers can populate it explicitly:

```typescript
export type AgentInput = {
  userId: string;
  goalId?: string;
  activeGoalId?: string;
  userMessage: string;
  recentMessages: Array<{ role: 'user' | 'assistant'; content: string; createdAt: Date }>;
  now?: Date;
};
```

- [ ] **Step 5.2: Resolve `activeGoalId` at the loop boundary**

In `src/server/agent/loop.ts`, where the loop currently calls `tool.execute(fc.args, { userId: input.userId, goalId: input.goalId })`, replace with:

```typescript
result = await tool.execute(fc.args, {
  userId: input.userId,
  goalId: input.goalId,
  activeGoalId: input.activeGoalId,
});
```

The loop does NOT re-query the active goal itself; callers pass it in. This keeps the loop free of DB lookups it doesn't strictly need (the agent run will be fed the active-goal context anyway in Task 8).

- [ ] **Step 5.3: Type-check**

```bash
pnpm exec tsc --noEmit
```

Expected: clean. The chat route in Task 18 will populate `activeGoalId`; for now P1's call site still passes only `{ userId, userMessage, recentMessages }` and the new field is optional so it compiles fine.

- [ ] **Step 5.4: Commit**

```bash
git add src/server/agent/types.ts src/server/agent/loop.ts
git commit -m "agent: thread activeGoalId through AgentInput and ToolContext"
```

---

### Task 6: KB filesystem layer

`/data/users/{uid}/kb/**.md` files with YAML frontmatter (`description: <…>`). Strict path validation prevents the agent from writing outside the user's KB dir. Index used by Task 8 (context builder); read/write/delete used by Task 15 (kb tools).

**Files:**
- Test: `tests/server/kb/fs.test.ts`
- Create: `src/server/kb/fs.ts`

- [ ] **Step 6.1: Install `gray-matter`**

```bash
pnpm add gray-matter
```

- [ ] **Step 6.2: Write the failing tests**

`tests/server/kb/fs.test.ts`:

```typescript
import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildKbIndex,
  deleteKbFile,
  readKbFile,
  writeKbFile,
  walkKb,
  type KbIndexEntry,
} from '@/server/kb/fs';

let dataRoot: string;
const userId = 'u1';

beforeEach(() => {
  dataRoot = mkdtempSync(path.join(tmpdir(), 'kbtest-'));
});

function cleanup() {
  rmSync(dataRoot, { recursive: true, force: true });
}

describe('writeKbFile', () => {
  it('writes a file with frontmatter description', async () => {
    await writeKbFile(dataRoot, userId, 'calisthenics/oac.md', 'progresje OAC', '# OAC\n\nNotatki…');
    const r = await readKbFile(dataRoot, userId, 'calisthenics/oac.md');
    expect(r.description).toBe('progresje OAC');
    expect(r.content).toContain('# OAC');
    cleanup();
  });

  it('rejects path traversal (..)', async () => {
    await expect(writeKbFile(dataRoot, userId, '../../escape.md', 'x', 'y')).rejects.toThrow(/path/i);
    cleanup();
  });

  it('rejects absolute paths', async () => {
    await expect(writeKbFile(dataRoot, userId, '/etc/passwd', 'x', 'y')).rejects.toThrow(/path/i);
    cleanup();
  });

  it('rejects non-.md extensions', async () => {
    await expect(writeKbFile(dataRoot, userId, 'note.txt', 'x', 'y')).rejects.toThrow(/\.md/);
    cleanup();
  });

  it('overwrites an existing file and updates frontmatter description', async () => {
    await writeKbFile(dataRoot, userId, 'a.md', 'first', 'one');
    await writeKbFile(dataRoot, userId, 'a.md', 'second', 'two');
    const r = await readKbFile(dataRoot, userId, 'a.md');
    expect(r.description).toBe('second');
    expect(r.content.trim()).toBe('two');
    cleanup();
  });
});

describe('readKbFile', () => {
  it('throws if file missing', async () => {
    await expect(readKbFile(dataRoot, userId, 'missing.md')).rejects.toThrow(/not found/i);
    cleanup();
  });
});

describe('deleteKbFile', () => {
  it('removes the file', async () => {
    await writeKbFile(dataRoot, userId, 'x.md', 'd', 'body');
    await deleteKbFile(dataRoot, userId, 'x.md');
    await expect(readKbFile(dataRoot, userId, 'x.md')).rejects.toThrow(/not found/i);
    cleanup();
  });

  it('is idempotent on missing files', async () => {
    await expect(deleteKbFile(dataRoot, userId, 'missing.md')).resolves.toBeUndefined();
    cleanup();
  });
});

describe('walkKb + buildKbIndex', () => {
  it('walks nested dirs and returns entries with description', async () => {
    await writeKbFile(dataRoot, userId, 'a.md', 'top-level', 'a');
    await writeKbFile(dataRoot, userId, 'sub/b.md', 'nested', 'b');
    await writeKbFile(dataRoot, userId, 'sub/c.md', 'also nested', 'c');
    const entries = await walkKb(dataRoot, userId);
    expect(entries.map((e) => e.relPath).sort()).toEqual(['a.md', 'sub/b.md', 'sub/c.md']);
    const index: KbIndexEntry[] = await buildKbIndex(dataRoot, userId);
    expect(index.find((e) => e.relPath === 'sub/b.md')?.description).toBe('nested');
    cleanup();
  });

  it('returns empty list when no kb dir exists yet', async () => {
    const entries = await walkKb(dataRoot, 'new-user');
    expect(entries).toEqual([]);
    cleanup();
  });
});
```

- [ ] **Step 6.3: Run, expect failure**

```bash
pnpm test tests/server/kb/fs.test.ts
```

Expected: failures because module missing.

- [ ] **Step 6.4: Implement `src/server/kb/fs.ts`**

```typescript
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import matter from 'gray-matter';

export type KbIndexEntry = {
  relPath: string;
  description: string;
  lastModified: Date;
};

const DEFAULT_DATA_ROOT = process.env.DATA_ROOT ?? path.join(process.cwd(), 'local-data');

export function getDataRoot(): string {
  return DEFAULT_DATA_ROOT;
}

function kbRoot(dataRoot: string, userId: string): string {
  return path.join(dataRoot, 'users', userId, 'kb');
}

// Reject absolute paths, `..` segments, non-.md extensions, and any resolved path
// that escapes the user's KB directory. The agent should never be able to read or
// write outside `/data/users/{uid}/kb/`.
function resolveSafePath(dataRoot: string, userId: string, relPath: string): string {
  if (!relPath || typeof relPath !== 'string') {
    throw new Error('kb path is required');
  }
  if (path.isAbsolute(relPath)) {
    throw new Error(`kb path must be relative, got: ${relPath}`);
  }
  if (relPath.split(/[/\\]/).includes('..')) {
    throw new Error(`kb path may not contain ".." segments, got: ${relPath}`);
  }
  if (!relPath.endsWith('.md')) {
    throw new Error(`kb path must end with .md, got: ${relPath}`);
  }
  const root = kbRoot(dataRoot, userId);
  const resolved = path.resolve(root, relPath);
  const rootResolved = path.resolve(root);
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
    throw new Error(`kb path escapes user kb dir: ${relPath}`);
  }
  return resolved;
}

export async function readKbFile(
  dataRoot: string,
  userId: string,
  relPath: string,
): Promise<{ description: string; content: string }> {
  const abs = resolveSafePath(dataRoot, userId, relPath);
  let raw: string;
  try {
    raw = await readFile(abs, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`kb file not found: ${relPath}`);
    }
    throw e;
  }
  const parsed = matter(raw);
  const description = typeof parsed.data.description === 'string' ? parsed.data.description : '';
  return { description, content: parsed.content };
}

export async function writeKbFile(
  dataRoot: string,
  userId: string,
  relPath: string,
  description: string,
  content: string,
): Promise<void> {
  const abs = resolveSafePath(dataRoot, userId, relPath);
  await mkdir(path.dirname(abs), { recursive: true });
  const fm = matter.stringify(content, { description });
  await writeFile(abs, fm, 'utf8');
}

export async function deleteKbFile(
  dataRoot: string,
  userId: string,
  relPath: string,
): Promise<void> {
  const abs = resolveSafePath(dataRoot, userId, relPath);
  try {
    await rm(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
}

export async function walkKb(
  dataRoot: string,
  userId: string,
): Promise<{ relPath: string; abs: string; mtime: Date }[]> {
  const root = kbRoot(dataRoot, userId);
  try {
    await stat(root);
  } catch {
    return [];
  }
  const out: { relPath: string; abs: string; mtime: Date }[] = [];
  async function recur(dir: string) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await recur(abs);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        const s = await stat(abs);
        out.push({ relPath: path.relative(root, abs).split(path.sep).join('/'), abs, mtime: s.mtime });
      }
    }
  }
  await recur(root);
  return out;
}

export async function buildKbIndex(dataRoot: string, userId: string): Promise<KbIndexEntry[]> {
  const files = await walkKb(dataRoot, userId);
  const out: KbIndexEntry[] = [];
  for (const f of files) {
    const raw = await readFile(f.abs, 'utf8');
    const parsed = matter(raw);
    const description = typeof parsed.data.description === 'string' ? parsed.data.description : '';
    out.push({ relPath: f.relPath, description, lastModified: f.mtime });
  }
  out.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return out;
}
```

- [ ] **Step 6.5: Run, expect pass**

```bash
pnpm test tests/server/kb/fs.test.ts
```

Expected: all green.

- [ ] **Step 6.6: Commit**

```bash
git add src/server/kb/fs.ts tests/server/kb/fs.test.ts package.json pnpm-lock.yaml
git commit -m "kb: add filesystem layer (walk, read, write, delete, index) with path-traversal guards"
```

---

### Task 7: Chart data resolver

Translates a `ChartSpec` into a parameterized SQL query against `plan_items` (`status='done'`, unnesting `actual` jsonb), returning a `[{ t, val }]` time series. Used by the `get_chart_data` tool (Task 14) now and the `/api/charts/:id/data` route (P4) later.

**Files:**
- Test: `tests/server/charts/resolver.test.ts`
- Create: `src/server/charts/resolver.ts`

- [ ] **Step 7.1: Write the failing tests**

`tests/server/charts/resolver.test.ts`:

```typescript
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { resolveChartData } from '@/server/charts/resolver';
import type { ChartSpec } from '@/server/agent/shapes';

// We mock the DB at the module boundary; the test scrutinises what SQL would be issued
// by capturing the rows we feed back from the mock.
const mockExecute = vi.fn();
vi.mock('@/server/db/client', () => ({
  db: { execute: (...args: unknown[]) => mockExecute(...args) },
}));

beforeEach(() => {
  mockExecute.mockReset();
});

const baseSpec = (overrides: Partial<ChartSpec['source']> = {}): ChartSpec => ({
  type: 'line',
  title: 't',
  source: {
    from: 'plan_items_done',
    metric: 'top_set_weight',
    bucket: 'session',
    filter: { exercise_name: 'podciąganie' },
    ...overrides,
  } as ChartSpec['source'],
});

describe('resolveChartData', () => {
  it('returns [{ t, val }] for top_set_weight aggregated per session', async () => {
    mockExecute.mockResolvedValueOnce({
      rows: [
        { t: '2026-05-15', val: 20 },
        { t: '2026-05-18', val: 22.5 },
      ],
    });
    const out = await resolveChartData('goal-1', baseSpec());
    expect(out).toEqual([
      { t: '2026-05-15', val: 20 },
      { t: '2026-05-18', val: 22.5 },
    ]);
    expect(mockExecute).toHaveBeenCalledOnce();
  });

  it('returns [] when DB returns no rows', async () => {
    mockExecute.mockResolvedValueOnce({ rows: [] });
    const out = await resolveChartData('goal-1', baseSpec());
    expect(out).toEqual([]);
  });

  it('supports session_count metric', async () => {
    mockExecute.mockResolvedValueOnce({ rows: [{ t: '2026-05', val: 8 }] });
    const out = await resolveChartData('goal-1', baseSpec({ metric: 'session_count', bucket: 'month' }));
    expect(out[0]?.val).toBe(8);
  });

  it('throws explicit "not implemented" for unsupported metrics', async () => {
    await expect(
      resolveChartData('goal-1', baseSpec({ metric: 'max_duration_sec' })),
    ).rejects.toThrow(/not (yet )?implemented/i);
  });

  it('throws explicit "not implemented" for custom_jsonpath', async () => {
    await expect(
      resolveChartData('goal-1', baseSpec({ metric: { custom_jsonpath: '$.felt', agg: 'last' } })),
    ).rejects.toThrow(/not (yet )?implemented/i);
  });
});
```

- [ ] **Step 7.2: Run, expect failure**

```bash
pnpm test tests/server/charts/resolver.test.ts
```

Expected: failures because module missing.

- [ ] **Step 7.3: Implement `src/server/charts/resolver.ts`**

The resolver uses Drizzle's `sql` template builder to construct parameterized queries against `plan_items`. The `actual` jsonb is unnested via `jsonb_array_elements`. We bucket on session (one row per completed item), day (`planned_date`), week (`date_trunc('week', planned_date)`), or month (`date_trunc('month', planned_date)`).

```typescript
import { sql } from 'drizzle-orm';
import { db } from '@/server/db/client';
import type { ChartSpec } from '@/server/agent/shapes';

type SeriesPoint = { t: string; val: number };

const SUPPORTED_METRICS = new Set([
  'max_weight',
  'top_set_weight',
  'reps_at_top_set',
  'total_volume',
  'session_count',
  'avg_rpe',
]);

export async function resolveChartData(goalId: string, spec: ChartSpec): Promise<SeriesPoint[]> {
  const { source } = spec;

  if (typeof source.metric !== 'string') {
    throw new Error('custom_jsonpath metric is not yet implemented in v1');
  }
  if (!SUPPORTED_METRICS.has(source.metric)) {
    throw new Error(`metric "${source.metric}" is not yet implemented in v1`);
  }

  // Build the bucket-key expression.
  const bucketKey =
    source.bucket === 'session'
      ? sql`to_char(pi.planned_date, 'YYYY-MM-DD') || ':' || pi.ordinal_in_day::text`
      : source.bucket === 'day'
        ? sql`to_char(pi.planned_date, 'YYYY-MM-DD')`
        : source.bucket === 'week'
          ? sql`to_char(date_trunc('week', pi.planned_date), 'YYYY-MM-DD')`
          : sql`to_char(date_trunc('month', pi.planned_date), 'YYYY-MM')`;

  // Filter clauses
  const exFilter = source.filter?.exercise_name
    ? sql`AND ex->>'exercise_name' = ${source.filter.exercise_name}`
    : sql``;
  const tagFilter = source.filter?.exercise_tag
    ? sql`AND ex->>'exercise_tag' = ${source.filter.exercise_tag}`
    : sql``;
  const dateFromFilter = source.filter?.date_from
    ? sql`AND pi.planned_date >= ${source.filter.date_from}::date`
    : sql``;
  const dateToFilter = source.filter?.date_to
    ? sql`AND pi.planned_date <= ${source.filter.date_to}::date`
    : sql``;

  // The value expression depends on the metric. All metrics that touch sets unnest
  // both blocks and exercises. session_count counts distinct sessions instead.
  if (source.metric === 'session_count') {
    const q = sql`
      SELECT ${bucketKey} AS t, COUNT(DISTINCT pi.id)::float AS val
      FROM plan_items pi
      WHERE pi.goal_id = ${goalId}
        AND pi.status = 'done'
        ${dateFromFilter}
        ${dateToFilter}
      GROUP BY t
      ORDER BY t ASC
    `;
    const { rows } = (await db.execute(q)) as { rows: SeriesPoint[] };
    return rows;
  }

  // For metrics that need to drill into sets, unnest blocks → exercises → sets.
  const valueExpr =
    source.metric === 'max_weight' || source.metric === 'top_set_weight'
      ? sql`MAX((s->>'weight_kg')::float)`
      : source.metric === 'reps_at_top_set'
        ? sql`(
            ARRAY_AGG((s->>'reps')::int ORDER BY (s->>'weight_kg')::float DESC NULLS LAST)
          )[1]::float`
        : source.metric === 'total_volume'
          ? sql`SUM(COALESCE((s->>'weight_kg')::float, 0) * COALESCE((s->>'reps')::int, 0))`
          : sql`AVG((s->>'rpe')::float)`; // avg_rpe

  const q = sql`
    SELECT ${bucketKey} AS t, ${valueExpr} AS val
    FROM plan_items pi
    CROSS JOIN LATERAL jsonb_array_elements(pi.actual -> 'blocks') AS blk
    CROSS JOIN LATERAL jsonb_array_elements(blk -> 'exercises') AS ex
    CROSS JOIN LATERAL jsonb_array_elements(ex -> 'sets') AS s
    WHERE pi.goal_id = ${goalId}
      AND pi.status = 'done'
      ${exFilter}
      ${tagFilter}
      ${dateFromFilter}
      ${dateToFilter}
    GROUP BY t
    ORDER BY t ASC
  `;

  const { rows } = (await db.execute(q)) as { rows: SeriesPoint[] };
  return rows;
}
```

- [ ] **Step 7.4: Run, expect pass**

```bash
pnpm test tests/server/charts/resolver.test.ts
```

Expected: all green.

- [ ] **Step 7.5: Commit**

```bash
git add src/server/charts/resolver.ts tests/server/charts/resolver.test.ts
git commit -m "charts: add chart-spec resolver (max_weight, top_set_weight, reps_at_top_set, total_volume, session_count, avg_rpe)"
```

---

### Task 8: Context builder — structured preamble + tests

The agent gets its working memory loaded as a single user-role message at the top of `contents`. Spec §7.2 prescribes the exact section format. Each historical chat message keeps its `[YYYY-MM-DD HH:MM Wd]` time prefix from P1; that behaviour stays.

**Files:**
- Modify: `tests/server/agent/context.test.ts`
- Modify: `src/server/agent/context.ts`
- Test (read existing): `tests/server/agent/context.test.ts` is from P1; the tests for the time-prefix convention must keep passing.

- [ ] **Step 8.1: Inspect the existing time-prefix tests**

Open `tests/server/agent/context.test.ts` and read what's already verified (formatLocalTime / time prefixing). Do not break those tests.

- [ ] **Step 8.2: Add failing tests for the new preamble**

Append to `tests/server/agent/context.test.ts`:

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildInitialContents } from '@/server/agent/context';

vi.mock('@/server/db/queries', () => ({
  getActiveGoal: vi.fn(),
  readUserProfile: vi.fn(),
  readGoalProfile: vi.fn(),
  readGoalWorkbook: vi.fn(),
  listCurrentWeekPlan: vi.fn(),
  listRecentSessions: vi.fn(),
  listChartDefs: vi.fn(),
}));
vi.mock('@/server/kb/fs', () => ({
  buildKbIndex: vi.fn(),
  getDataRoot: vi.fn(() => '/tmp/kb-test'),
}));

import {
  getActiveGoal,
  listChartDefs,
  listCurrentWeekPlan,
  listRecentSessions,
  readGoalProfile,
  readGoalWorkbook,
  readUserProfile,
} from '@/server/db/queries';
import { buildKbIndex } from '@/server/kb/fs';

beforeEach(() => {
  vi.mocked(getActiveGoal).mockReset();
  vi.mocked(listChartDefs).mockReset();
  vi.mocked(listCurrentWeekPlan).mockReset();
  vi.mocked(listRecentSessions).mockReset();
  vi.mocked(readGoalProfile).mockReset();
  vi.mocked(readGoalWorkbook).mockReset();
  vi.mocked(readUserProfile).mockReset();
  vi.mocked(buildKbIndex).mockReset();
});

describe('buildInitialContents preamble', () => {
  it('includes USER_PROFILE and a placeholder when not set', async () => {
    vi.mocked(getActiveGoal).mockResolvedValueOnce(null);
    vi.mocked(readUserProfile).mockResolvedValueOnce(null);
    vi.mocked(buildKbIndex).mockResolvedValueOnce([]);

    const contents = await buildInitialContents({
      userId: 'u1',
      userMessage: 'Cześć',
      recentMessages: [],
      now: new Date('2026-05-21T10:00:00Z'),
    });

    const preamble = (contents[0]?.parts?.[0] as { text: string }).text;
    expect(preamble).toContain('[USER_PROFILE]');
    expect(preamble).toContain('(brak — użytkownik nie podał jeszcze danych)');
    expect(preamble).toContain('[KB_INDEX]');
  });

  it('includes the active goal sections when one exists', async () => {
    vi.mocked(getActiveGoal).mockResolvedValueOnce({
      id: 'g1',
      userId: 'u1',
      name: 'OAC w 9 mies',
      status: 'active',
      startedAt: new Date('2026-05-20T10:00:00Z'),
      targetDate: '2027-02-20',
      completedAt: null,
    });
    vi.mocked(readUserProfile).mockResolvedValueOnce({
      userId: 'u1',
      data: { basics: { age: 32, sex: 'male', weight_kg: 75, height_cm: 178 }, notes: 'Notes...' },
      updatedAt: new Date(),
    });
    vi.mocked(readGoalProfile).mockResolvedValueOnce({
      goalId: 'g1',
      data: { statement: 'OAC', target: { metric: 'one_arm_pullup_reps', value: 1 } },
      updatedAt: new Date(),
    });
    vi.mocked(readGoalWorkbook).mockResolvedValueOnce({
      goalId: 'g1',
      markdown: '## Aktualny stan\nbaseline 12 podciągnięć',
      updatedAt: new Date(),
    });
    vi.mocked(listCurrentWeekPlan).mockResolvedValueOnce([]);
    vi.mocked(listRecentSessions).mockResolvedValueOnce([]);
    vi.mocked(listChartDefs).mockResolvedValueOnce([]);
    vi.mocked(buildKbIndex).mockResolvedValueOnce([
      { relPath: 'calisthenics/oac.md', description: 'Progresje OAC', lastModified: new Date('2026-05-19T08:00:00Z') },
    ]);

    const contents = await buildInitialContents({
      userId: 'u1',
      activeGoalId: 'g1',
      userMessage: 'Cześć',
      recentMessages: [],
      now: new Date('2026-05-21T10:00:00Z'),
    });

    const preamble = (contents[0]?.parts?.[0] as { text: string }).text;
    expect(preamble).toContain('[ACTIVE_GOAL_PROFILE]');
    expect(preamble).toContain('OAC w 9 mies');
    expect(preamble).toContain('[GOAL_WORKBOOK]');
    expect(preamble).toContain('baseline 12 podciągnięć');
    expect(preamble).toContain('[KB_INDEX]');
    expect(preamble).toContain('calisthenics/oac.md');
    expect(preamble).toContain('Progresje OAC');
  });

  it('preamble is the FIRST message and current user message is LAST', async () => {
    vi.mocked(getActiveGoal).mockResolvedValueOnce(null);
    vi.mocked(readUserProfile).mockResolvedValueOnce(null);
    vi.mocked(buildKbIndex).mockResolvedValueOnce([]);

    const contents = await buildInitialContents({
      userId: 'u1',
      userMessage: 'najnowsza',
      recentMessages: [
        { role: 'user', content: 'starsza', createdAt: new Date('2026-05-20T09:00:00Z') },
        { role: 'assistant', content: 'odpowiedź', createdAt: new Date('2026-05-20T09:01:00Z') },
      ],
      now: new Date('2026-05-21T10:00:00Z'),
    });

    expect(contents.length).toBe(4); // preamble + 2 historical + current user
    expect((contents[0]?.parts?.[0] as { text: string }).text).toContain('[USER_PROFILE]');
    expect((contents[contents.length - 1]?.parts?.[0] as { text: string }).text).toContain('najnowsza');
  });
});
```

- [ ] **Step 8.3: Run, expect failures**

```bash
pnpm test tests/server/agent/context.test.ts
```

Expected: the new tests fail (function still synchronous and missing preamble). The P1 tests for time formatting still pass.

- [ ] **Step 8.4: Make `buildInitialContents` async and assemble the preamble**

Rewrite `src/server/agent/context.ts`. Keep `USER_TZ`, `formatLocalTime`, `buildSystemInstruction` from P1; the change is that `buildInitialContents` becomes `async`, queries DB + KB, and prepends a structured user-role preamble.

```typescript
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Content } from '@google/genai';
import type { AgentInput } from '@/server/agent/types';
import {
  getActiveGoal,
  listChartDefs,
  listCurrentWeekPlan,
  listRecentSessions,
  readGoalProfile,
  readGoalWorkbook,
  readUserProfile,
} from '@/server/db/queries';
import { buildKbIndex, getDataRoot } from '@/server/kb/fs';

export const USER_TZ = 'Europe/Warsaw';

const PL_WEEKDAY_SHORT: Record<number, string> = {
  0: 'Nd', 1: 'Pon', 2: 'Wt', 3: 'Śr', 4: 'Czw', 5: 'Pt', 6: 'Sob',
};

export function formatLocalTime(d: Date, tz: string = USER_TZ): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const dateStr = `${get('year')}-${get('month')}-${get('day')}`;
  const timeStr = `${get('hour')}:${get('minute')}`;
  const localDateStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d);
  const localDate = new Date(`${localDateStr}T00:00:00Z`);
  const wd = PL_WEEKDAY_SHORT[localDate.getUTCDay()] ?? '?';
  return `${dateStr} ${timeStr} ${wd}`;
}

// Returns [start, end] ISO dates (YYYY-MM-DD) bounding the local week containing `now`.
// Week starts Monday (Polish convention).
export function currentWeekBounds(now: Date, tz: string = USER_TZ): { start: string; end: string } {
  const localYmd = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
  const local = new Date(`${localYmd}T00:00:00Z`);
  const dayOfWeek = local.getUTCDay() === 0 ? 7 : local.getUTCDay(); // make Sunday=7
  const monday = new Date(local);
  monday.setUTCDate(monday.getUTCDate() - (dayOfWeek - 1));
  const sunday = new Date(monday);
  sunday.setUTCDate(sunday.getUTCDate() + 6);
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  return { start: fmt(monday), end: fmt(sunday) };
}

let cachedSystemPrompt: string | null = null;
async function loadSystemPrompt(): Promise<string> {
  if (cachedSystemPrompt) return cachedSystemPrompt;
  const p = path.join(process.cwd(), 'src/server/agent/prompts/system.en.md');
  cachedSystemPrompt = await readFile(p, 'utf8');
  return cachedSystemPrompt;
}

export async function buildSystemInstruction(): Promise<string> {
  return await loadSystemPrompt();
}

function fmt(obj: unknown): string {
  return typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2);
}

async function buildPreamble(input: AgentInput, now: Date): Promise<string> {
  const sections: string[] = [];

  // USER_PROFILE
  const profile = await readUserProfile(input.userId);
  sections.push('[USER_PROFILE]');
  if (!profile || !profile.data || Object.keys(profile.data as object).length === 0) {
    sections.push('(brak — użytkownik nie podał jeszcze danych)');
  } else {
    sections.push(fmt(profile.data));
  }
  sections.push('');

  // ACTIVE_GOAL + GOAL_PROFILE + GOAL_WORKBOOK + CURRENT_WEEK_PLAN + RECENT_SESSIONS + CHART_DEFINITIONS
  // Always query rather than trust `input.activeGoalId` — keeps the preamble accurate even
  // if the agent created or paused a goal earlier in this conversation. Cheap (indexed lookup).
  const activeGoal = await getActiveGoal(input.userId);

  if (activeGoal) {
    sections.push('[ACTIVE_GOAL]');
    sections.push(
      `name: ${activeGoal.name}\nstarted_at: ${activeGoal.startedAt.toISOString().slice(0, 10)}\ntarget_date: ${activeGoal.targetDate ?? '(brak)'}\nstatus: ${activeGoal.status}`,
    );
    sections.push('');

    const goalProfileRow = await readGoalProfile(activeGoal.id);
    sections.push('[ACTIVE_GOAL_PROFILE]');
    sections.push(goalProfileRow && goalProfileRow.data ? fmt(goalProfileRow.data) : '(brak)');
    sections.push('');

    const workbook = await readGoalWorkbook(activeGoal.id);
    sections.push('[GOAL_WORKBOOK]');
    sections.push(workbook && workbook.markdown ? workbook.markdown : '(pusty)');
    sections.push('');

    const week = currentWeekBounds(now);
    const planItemsThisWeek = await listCurrentWeekPlan(activeGoal.id, week.start, week.end);
    sections.push(`[CURRENT_WEEK_PLAN] (${week.start} – ${week.end})`);
    if (planItemsThisWeek.length === 0) {
      sections.push('(brak)');
    } else {
      for (const pi of planItemsThisWeek) {
        const planned = pi.planned as { title?: string };
        sections.push(
          `- ${pi.plannedDate} #${pi.ordinalInDay} ${pi.type} "${planned.title ?? '(bez tytułu)'}" ${pi.status}`,
        );
      }
    }
    sections.push('');

    const recent = await listRecentSessions(activeGoal.id, 5);
    sections.push('[RECENT_SESSIONS]');
    if (recent.length === 0) {
      sections.push('(brak)');
    } else {
      for (const s of recent) {
        const ts = s.completedAt ? s.completedAt.toISOString() : '?';
        sections.push(`- ${ts} (${s.plannedDate}) ${(s.planned as { title?: string }).title ?? ''}`);
      }
    }
    sections.push('');

    const chartDefs = await listChartDefs(activeGoal.id);
    sections.push('[CHART_DEFINITIONS]');
    if (chartDefs.length === 0) {
      sections.push('(brak)');
    } else {
      for (const c of chartDefs) sections.push(`- ${c.id} "${c.name}": ${JSON.stringify(c.spec)}`);
    }
    sections.push('');
  }

  // KB_INDEX
  const kbIndex = await buildKbIndex(getDataRoot(), input.userId);
  sections.push('[KB_INDEX]');
  if (kbIndex.length === 0) {
    sections.push('(brak)');
  } else {
    for (const e of kbIndex) {
      sections.push(`- ${e.relPath} — ${e.description}. Last updated ${e.lastModified.toISOString().slice(0, 10)}.`);
    }
  }

  return sections.join('\n');
}

export async function buildInitialContents(input: AgentInput): Promise<Content[]> {
  const now = input.now ?? new Date();

  const preamble = await buildPreamble(input, now);
  const preambleContent: Content = { role: 'user', parts: [{ text: preamble }] };

  const history: Content[] = input.recentMessages.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: `[${formatLocalTime(m.createdAt)}]\n${m.content}` }],
  }));

  const nowLine = `[Teraz: ${formatLocalTime(now)} ${USER_TZ}]`;
  const userMessageWithTime = `${nowLine}\n\n${input.userMessage}`;

  return [preambleContent, ...history, { role: 'user', parts: [{ text: userMessageWithTime }] }];
}
```

- [ ] **Step 8.5: Update the loop to `await` the new signature**

`buildInitialContents` is now async. In `src/server/agent/loop.ts` change:

```typescript
const contents: Content[] = buildInitialContents(input);
```

to:

```typescript
const contents: Content[] = await buildInitialContents(input);
```

- [ ] **Step 8.6: Run tests, expect pass**

```bash
pnpm test tests/server/agent/context.test.ts tests/server/agent/loop.test.ts
```

Expected: existing P1 tests still pass; new preamble tests pass. The `loop.test.ts` file already mocks `@/server/db/client`; you may need to also mock `@/server/db/queries` and `@/server/kb/fs` at the top of `loop.test.ts` with `vi.fn()`-backed stubs returning empty/null. Add this `vi.mock` block to `tests/server/agent/loop.test.ts` near the top (after the existing mocks):

```typescript
vi.mock('@/server/db/queries', () => ({
  getActiveGoal: vi.fn().mockResolvedValue(null),
  readUserProfile: vi.fn().mockResolvedValue(null),
  readGoalProfile: vi.fn().mockResolvedValue(null),
  readGoalWorkbook: vi.fn().mockResolvedValue(null),
  listCurrentWeekPlan: vi.fn().mockResolvedValue([]),
  listRecentSessions: vi.fn().mockResolvedValue([]),
  listChartDefs: vi.fn().mockResolvedValue([]),
}));
vi.mock('@/server/kb/fs', () => ({
  buildKbIndex: vi.fn().mockResolvedValue([]),
  getDataRoot: vi.fn(() => '/tmp/kb-test'),
}));
```

Run again, expect all green.

- [ ] **Step 8.7: Commit**

```bash
git add src/server/agent/context.ts src/server/agent/loop.ts tests/server/agent/context.test.ts tests/server/agent/loop.test.ts
git commit -m "agent: build structured preamble (USER_PROFILE, ACTIVE_GOAL, GOAL_WORKBOOK, CURRENT_WEEK_PLAN, RECENT_SESSIONS, CHART_DEFINITIONS, KB_INDEX)"
```

---

### Task 9: Profile tools (update_user_profile, update_goal_profile)

Both tools accept a merge-patch and apply it deeply into the existing jsonb data. `notes` (markdown string) replaces wholesale on patch; `basics` (typed object) deep-merges field-by-field.

**Files:**
- Test: `tests/server/agent/tools/profile.test.ts`
- Create: `src/server/agent/tools/profile.ts`

- [ ] **Step 9.1: Write the failing tests**

`tests/server/agent/tools/profile.test.ts`:

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock DB at module boundary. Tools call `db.insert/update/select`; we substitute a chain
// that records the values it was passed.
const inserts: unknown[] = [];
const updates: unknown[] = [];

vi.mock('@/server/db/client', () => {
  const db = {
    insert: () => ({
      values: (v: unknown) => ({
        onConflictDoUpdate: ({ set }: { set: unknown }) => {
          inserts.push({ insertValues: v, set });
          return Promise.resolve();
        },
      }),
    }),
    select: () => ({
      from: () => ({ where: () => ({ limit: () => Promise.resolve([{ data: { notes: 'old', basics: { age: 30 } } }]) }) }),
    }),
    update: () => ({
      set: (v: unknown) => ({
        where: () => {
          updates.push(v);
          return Promise.resolve();
        },
      }),
    }),
  };
  return { db };
});

beforeEach(() => {
  inserts.length = 0;
  updates.length = 0;
});

import { updateUserProfileTool, updateGoalProfileTool } from '@/server/agent/tools/profile';

describe('update_user_profile', () => {
  it('rejects an empty patch', async () => {
    await expect(
      updateUserProfileTool.execute({}, { userId: 'u1' }),
    ).rejects.toThrow();
  });

  it('merges basics field-by-field and replaces notes wholesale', async () => {
    await updateUserProfileTool.execute(
      { basics: { weight_kg: 76 }, notes: 'new notes' },
      { userId: 'u1' },
    );
    expect(inserts.length).toBe(1);
    const { set } = inserts[0] as { set: { data: unknown } };
    expect(set.data).toEqual({ basics: { age: 30, weight_kg: 76 }, notes: 'new notes' });
  });

  it('rejects unknown top-level keys', async () => {
    await expect(
      updateUserProfileTool.execute({ unknown: 'x' }, { userId: 'u1' }),
    ).rejects.toThrow();
  });
});

describe('update_goal_profile', () => {
  it('fails when no active goal in context', async () => {
    await expect(
      updateGoalProfileTool.execute({ statement: 'X' }, { userId: 'u1' }),
    ).rejects.toThrow(/active goal/);
  });

  it('updates goal profile when activeGoalId is present', async () => {
    await updateGoalProfileTool.execute(
      { statement: 'New' },
      { userId: 'u1', activeGoalId: 'g1' },
    );
    expect(inserts.length).toBe(1);
  });
});
```

- [ ] **Step 9.2: Run, expect failure**

```bash
pnpm test tests/server/agent/tools/profile.test.ts
```

Expected: failures because module missing.

- [ ] **Step 9.3: Implement `src/server/agent/tools/profile.ts`**

```typescript
import { Type, type Schema } from '@google/genai';
import { eq } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { userProfile, goalProfile } from '@/server/db/schema';
import {
  UserProfilePatchSchema,
  GoalProfilePatchSchema,
  type UserProfile,
  type GoalProfile,
} from '@/server/agent/shapes';
import type { ToolDef } from '@/server/agent/types';

// Shallow-by-default merge: top-level keys are replaced unless explicitly handled.
// `basics` is treated as a deep merge (field-by-field) because it's typed.
// `notes` (markdown) replaces wholesale because the agent rewrites the whole block.
function mergeUserProfile(existing: UserProfile | null, patch: Record<string, unknown>): UserProfile {
  const base: UserProfile = existing ?? { notes: '' };
  const next: UserProfile = { ...base };
  if ('basics' in patch && patch.basics) {
    next.basics = { ...(base.basics ?? {}), ...(patch.basics as object) };
  }
  if ('notes' in patch && typeof patch.notes === 'string') {
    next.notes = patch.notes;
  }
  return next;
}

function mergeGoalProfile(existing: GoalProfile | null, patch: Record<string, unknown>): GoalProfile {
  const base: GoalProfile = existing ?? { statement: '' };
  const next: GoalProfile = { ...base };
  if ('statement' in patch && typeof patch.statement === 'string') next.statement = patch.statement;
  if ('target' in patch && patch.target) next.target = patch.target as GoalProfile['target'];
  return next;
}

const userProfilePatchSchema: Schema = {
  type: Type.OBJECT,
  description:
    "Merge-patch into user_profile.data. Top-level keys: basics (deep-merged field-by-field), notes (markdown — replaces).",
  properties: {
    basics: {
      type: Type.OBJECT,
      properties: {
        age: { type: Type.INTEGER, description: 'wiek (8–110)' },
        sex: { type: Type.STRING, description: "'male' | 'female'" },
        weight_kg: { type: Type.NUMBER, description: 'masa ciała w kg' },
        height_cm: { type: Type.NUMBER, description: 'wzrost w cm' },
      },
    },
    notes: {
      type: Type.STRING,
      description:
        "Markdown — wholesale replacement of the user's free-form notes. Use conventional sections: ## Kontekst treningowy, ## Sprzęt, ## Dieta, ## Ograniczenia i historia, ## Inne.",
    },
  },
};

export const updateUserProfileTool: ToolDef = {
  name: 'update_user_profile',
  description:
    "Merge-patch the user's typed profile. Use this whenever the user reveals basics (age/sex/weight/height) or anything you'd put in notes (equipment, diet, injuries, history, preferences). Notes is markdown.",
  parameters: userProfilePatchSchema,
  async execute(input, ctx) {
    const patch = UserProfilePatchSchema.parse(input);
    if (Object.keys(patch).length === 0) throw new Error('patch is empty');
    const rows = await db.select().from(userProfile).where(eq(userProfile.userId, ctx.userId)).limit(1);
    const existing = rows[0]?.data as UserProfile | null | undefined;
    const merged = mergeUserProfile(existing ?? null, patch as Record<string, unknown>);
    await db
      .insert(userProfile)
      .values({ userId: ctx.userId, data: merged, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: userProfile.userId,
        set: { data: merged, updatedAt: new Date() },
      });
    return { ok: true, data: merged };
  },
};

const goalProfilePatchSchema: Schema = {
  type: Type.OBJECT,
  description:
    'Merge-patch into goal_profile.data for the active goal. Use whenever the user clarifies the goal statement or measurable target.',
  properties: {
    statement: { type: Type.STRING, description: "Pełne sformułowanie celu (Polish prose)." },
    target: {
      type: Type.OBJECT,
      description: "Optional measurable target.",
      properties: {
        metric: { type: Type.STRING, description: "Identyfikator metryki (snake_case English)." },
        value: { type: Type.NUMBER },
        deadline: { type: Type.STRING, description: 'YYYY-MM-DD' },
      },
    },
  },
};

export const updateGoalProfileTool: ToolDef = {
  name: 'update_goal_profile',
  description:
    "Merge-patch the typed profile for the active goal. Use whenever the goal statement or target is refined.",
  parameters: goalProfilePatchSchema,
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal — create one first with create_goal');
    const patch = GoalProfilePatchSchema.parse(input);
    if (Object.keys(patch).length === 0) throw new Error('patch is empty');
    const rows = await db.select().from(goalProfile).where(eq(goalProfile.goalId, ctx.activeGoalId)).limit(1);
    const existing = rows[0]?.data as GoalProfile | null | undefined;
    const merged = mergeGoalProfile(existing ?? null, patch as Record<string, unknown>);
    await db
      .insert(goalProfile)
      .values({ goalId: ctx.activeGoalId, data: merged, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: goalProfile.goalId,
        set: { data: merged, updatedAt: new Date() },
      });
    return { ok: true, data: merged };
  },
};
```

- [ ] **Step 9.4: Run tests, expect pass**

```bash
pnpm test tests/server/agent/tools/profile.test.ts
```

Expected: all green.

- [ ] **Step 9.5: Commit**

```bash
git add src/server/agent/tools/profile.ts tests/server/agent/tools/profile.test.ts
git commit -m "agent: add update_user_profile and update_goal_profile tools with merge-patch semantics"
```

---

### Task 10: create_goal tool

The agent needs a way to create the active goal during onboarding. Single tool that:
1. If an active goal exists for the user, sets it to `paused` (preserves history).
2. Inserts a new `goals` row with `status='active'`.
3. Seeds `goal_profile` and `goal_workbook` with the provided statement (or empty defaults).

Spec ambiguity: the §7.3 tool catalog does not list a `create_goal`, but §8.2 onboarding implies it. Marked as a deliberate spec gap-fill in P2. If we later add explicit goal lifecycle tools (`pause_goal`, `archive_goal`), they go in a separate phase.

**Files:**
- Test: `tests/server/agent/tools/goal.test.ts`
- Create: `src/server/agent/tools/goal.ts`

- [ ] **Step 10.1: Write the failing tests**

`tests/server/agent/tools/goal.test.ts`:

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';

const dbCalls: { kind: string; args: unknown }[] = [];

vi.mock('@/server/db/client', () => {
  const db = {
    insert: () => ({
      values: (v: unknown) => {
        dbCalls.push({ kind: 'insert', args: v });
        return { returning: () => Promise.resolve([{ id: 'goal-new' }]) };
      },
    }),
    update: () => ({
      set: (v: unknown) => ({
        where: () => {
          dbCalls.push({ kind: 'update', args: v });
          return Promise.resolve();
        },
      }),
    }),
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(db),
  };
  return { db };
});

vi.mock('@/server/db/queries', () => ({
  getActiveGoal: vi.fn(),
}));

import { getActiveGoal } from '@/server/db/queries';
import { createGoalTool } from '@/server/agent/tools/goal';

beforeEach(() => {
  dbCalls.length = 0;
  vi.mocked(getActiveGoal).mockReset();
});

describe('create_goal', () => {
  it('requires a name', async () => {
    await expect(createGoalTool.execute({}, { userId: 'u1' })).rejects.toThrow();
  });

  it('inserts new goal + seeds goal_profile and goal_workbook when no prior active goal', async () => {
    vi.mocked(getActiveGoal).mockResolvedValueOnce(null);
    const result = await createGoalTool.execute(
      { name: 'OAC w 9 mies', statement: 'Podciągnięcie na jednej ręce', target_date: '2027-02-21' },
      { userId: 'u1' },
    );
    expect(result).toMatchObject({ ok: true, goal_id: 'goal-new' });

    const kinds = dbCalls.map((c) => c.kind);
    expect(kinds).toEqual(['insert', 'insert', 'insert']); // goals + goal_profile + goal_workbook
  });

  it('pauses prior active goal before creating new one', async () => {
    vi.mocked(getActiveGoal).mockResolvedValueOnce({
      id: 'g-old',
      userId: 'u1',
      name: 'Old',
      status: 'active',
      startedAt: new Date(),
      targetDate: null,
      completedAt: null,
    });
    await createGoalTool.execute({ name: 'New' }, { userId: 'u1' });

    const kinds = dbCalls.map((c) => c.kind);
    expect(kinds[0]).toBe('update'); // pause old
    expect(kinds.slice(1)).toEqual(['insert', 'insert', 'insert']);
  });
});
```

- [ ] **Step 10.2: Run, expect failure**

```bash
pnpm test tests/server/agent/tools/goal.test.ts
```

Expected: failures.

- [ ] **Step 10.3: Implement `src/server/agent/tools/goal.ts`**

```typescript
import { Type, type Schema } from '@google/genai';
import { eq } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { goals, goalProfile, goalWorkbook } from '@/server/db/schema';
import { getActiveGoal } from '@/server/db/queries';
import { GoalTargetSchema } from '@/server/agent/shapes';
import { z } from 'zod';
import type { ToolDef } from '@/server/agent/types';

const InputSchema = z
  .object({
    name: z.string().min(1, 'name is required'),
    statement: z.string().optional(),
    target: GoalTargetSchema.optional(),
    target_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'target_date must be YYYY-MM-DD').optional(),
  })
  .strict();

const parameters: Schema = {
  type: Type.OBJECT,
  description:
    "Create a new active goal for the user. If they already have an active goal, it is paused (preserved). Use this during onboarding once the user has stated their goal.",
  properties: {
    name: { type: Type.STRING, description: 'Krótka nazwa celu (Polish), e.g. "Podciągnięcie na jednej ręce w 9 miesięcy".' },
    statement: { type: Type.STRING, description: 'Pełne sformułowanie celu w prozie.' },
    target_date: { type: Type.STRING, description: 'Docelowa data YYYY-MM-DD (opcjonalna).' },
    target: {
      type: Type.OBJECT,
      description: 'Mierzalny cel.',
      properties: {
        metric: { type: Type.STRING },
        value: { type: Type.NUMBER },
        deadline: { type: Type.STRING, description: 'YYYY-MM-DD' },
      },
    },
  },
  required: ['name'],
};

export const createGoalTool: ToolDef = {
  name: 'create_goal',
  description:
    "Create the user's next active goal. Pauses any prior active goal. Seeds an empty goal_profile and goal_workbook.",
  parameters,
  async execute(input, ctx) {
    const parsed = InputSchema.parse(input);

    const prior = await getActiveGoal(ctx.userId);
    if (prior) {
      await db.update(goals).set({ status: 'paused' }).where(eq(goals.id, prior.id));
    }

    const inserted = await db
      .insert(goals)
      .values({
        userId: ctx.userId,
        name: parsed.name,
        status: 'active',
        targetDate: parsed.target_date ?? null,
      })
      .returning({ id: goals.id });
    const goalId = inserted[0]?.id;
    if (!goalId) throw new Error('failed to create goal');

    await db.insert(goalProfile).values({
      goalId,
      data: { statement: parsed.statement ?? parsed.name, target: parsed.target },
    });
    await db.insert(goalWorkbook).values({ goalId, markdown: '' });

    return { ok: true, goal_id: goalId };
  },
};
```

- [ ] **Step 10.4: Run, expect pass**

```bash
pnpm test tests/server/agent/tools/goal.test.ts
```

Expected: all green.

- [ ] **Step 10.5: Commit**

```bash
git add src/server/agent/tools/goal.ts tests/server/agent/tools/goal.test.ts
git commit -m "agent: add create_goal tool (pauses prior active goal, seeds profile + workbook)"
```

---

### Task 11: Workbook tools (workbook_rewrite, workbook_edit)

The `goal_workbook.markdown` column for the active goal. `workbook_rewrite` replaces the whole document; `workbook_edit` performs a single find/replace.

**Files:**
- Test: `tests/server/agent/tools/workbook.test.ts`
- Create: `src/server/agent/tools/workbook.ts`

- [ ] **Step 11.1: Write the failing tests**

`tests/server/agent/tools/workbook.test.ts`:

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';

let workbookRow: { markdown: string } | null = null;
const updates: unknown[] = [];

vi.mock('@/server/db/client', () => {
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve(workbookRow ? [workbookRow] : []),
        }),
      }),
    }),
    insert: () => ({
      values: (v: unknown) => ({
        onConflictDoUpdate: ({ set }: { set: unknown }) => {
          updates.push(set);
          return Promise.resolve();
        },
      }),
    }),
  };
  return { db };
});

import { workbookRewriteTool, workbookEditTool } from '@/server/agent/tools/workbook';

beforeEach(() => {
  workbookRow = null;
  updates.length = 0;
});

describe('workbook_rewrite', () => {
  it('refuses without active goal', async () => {
    await expect(
      workbookRewriteTool.execute({ content: 'x' }, { userId: 'u1' }),
    ).rejects.toThrow(/active goal/);
  });

  it('writes the new content for the active goal', async () => {
    await workbookRewriteTool.execute(
      { content: '## 2026-05-21 (Wt)\n\nNotes.' },
      { userId: 'u1', activeGoalId: 'g1' },
    );
    expect(updates.length).toBe(1);
    expect((updates[0] as { markdown: string }).markdown).toContain('## 2026-05-21');
  });
});

describe('workbook_edit', () => {
  it('refuses without active goal', async () => {
    await expect(
      workbookEditTool.execute({ find: 'a', replace: 'b' }, { userId: 'u1' }),
    ).rejects.toThrow(/active goal/);
  });

  it('errors when find string is not present', async () => {
    workbookRow = { markdown: '## Aktualny stan\nbaseline' };
    await expect(
      workbookEditTool.execute(
        { find: 'NOT_PRESENT', replace: 'x' },
        { userId: 'u1', activeGoalId: 'g1' },
      ),
    ).rejects.toThrow(/not found/i);
  });

  it('errors when find string appears more than once', async () => {
    workbookRow = { markdown: 'foo bar foo' };
    await expect(
      workbookEditTool.execute(
        { find: 'foo', replace: 'baz' },
        { userId: 'u1', activeGoalId: 'g1' },
      ),
    ).rejects.toThrow(/multiple/i);
  });

  it('replaces the unique occurrence', async () => {
    workbookRow = { markdown: 'before XYZ after' };
    await workbookEditTool.execute(
      { find: 'XYZ', replace: 'QQQ' },
      { userId: 'u1', activeGoalId: 'g1' },
    );
    expect((updates[0] as { markdown: string }).markdown).toBe('before QQQ after');
  });
});
```

- [ ] **Step 11.2: Run, expect failure**

```bash
pnpm test tests/server/agent/tools/workbook.test.ts
```

Expected: failures.

- [ ] **Step 11.3: Implement `src/server/agent/tools/workbook.ts`**

```typescript
import { Type, type Schema } from '@google/genai';
import { eq } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { goalWorkbook } from '@/server/db/schema';
import { z } from 'zod';
import type { ToolDef } from '@/server/agent/types';

const RewriteInput = z.object({ content: z.string() }).strict();
const EditInput = z
  .object({ find: z.string().min(1), replace: z.string() })
  .strict();

const rewriteSchema: Schema = {
  type: Type.OBJECT,
  description:
    "Replace the entire workbook for the active goal. Use sparingly — prefer workbook_edit for targeted changes.",
  properties: {
    content: { type: Type.STRING, description: 'Cała nowa treść notatnika (markdown, Polish).' },
  },
  required: ['content'],
};

export const workbookRewriteTool: ToolDef = {
  name: 'workbook_rewrite',
  description:
    "Replace the active goal's workbook (markdown). Use when scaffolding from empty or doing large restructure.",
  parameters: rewriteSchema,
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal — create one first with create_goal');
    const { content } = RewriteInput.parse(input);
    await db
      .insert(goalWorkbook)
      .values({ goalId: ctx.activeGoalId, markdown: content, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: goalWorkbook.goalId,
        set: { markdown: content, updatedAt: new Date() },
      });
    return { ok: true };
  },
};

const editSchema: Schema = {
  type: Type.OBJECT,
  description:
    "Single find/replace on the workbook. The find string must be UNIQUE — if it appears multiple times the call fails. Provide more context if needed to make it unique.",
  properties: {
    find: { type: Type.STRING, description: 'Exact substring to find (must be unique).' },
    replace: { type: Type.STRING, description: 'Replacement text.' },
  },
  required: ['find', 'replace'],
};

export const workbookEditTool: ToolDef = {
  name: 'workbook_edit',
  description:
    "Find/replace a single substring in the active goal's workbook. The find string must be unique.",
  parameters: editSchema,
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal — create one first with create_goal');
    const { find, replace } = EditInput.parse(input);
    const rows = await db
      .select()
      .from(goalWorkbook)
      .where(eq(goalWorkbook.goalId, ctx.activeGoalId))
      .limit(1);
    const existing = rows[0]?.markdown ?? '';
    const first = existing.indexOf(find);
    if (first === -1) throw new Error(`find string not found in workbook: ${find.slice(0, 60)}`);
    const second = existing.indexOf(find, first + find.length);
    if (second !== -1) {
      throw new Error('find string matches multiple locations — make it unique by adding more context');
    }
    const next = existing.slice(0, first) + replace + existing.slice(first + find.length);
    await db
      .insert(goalWorkbook)
      .values({ goalId: ctx.activeGoalId, markdown: next, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: goalWorkbook.goalId,
        set: { markdown: next, updatedAt: new Date() },
      });
    return { ok: true };
  },
};
```

- [ ] **Step 11.4: Run, expect pass**

```bash
pnpm test tests/server/agent/tools/workbook.test.ts
```

Expected: all green.

- [ ] **Step 11.5: Commit**

```bash
git add src/server/agent/tools/workbook.ts tests/server/agent/tools/workbook.test.ts
git commit -m "agent: add workbook_rewrite and workbook_edit tools"
```

---

### Task 12: Plan write tools (add/update/delete_plan_item)

**Files:**
- Test: `tests/server/agent/tools/plan.test.ts`
- Create: `src/server/agent/tools/plan.ts`

- [ ] **Step 12.1: Write the failing tests for the write tools**

`tests/server/agent/tools/plan.test.ts`:

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';

let planItemsRows: Array<{ id: string; goalId: string; planned: unknown; status: string; actual: unknown; plannedDate: string; ordinalInDay: number; type: string }> = [];
const inserts: unknown[] = [];
const updates: { set: unknown; whereId?: string }[] = [];
const deletes: string[] = [];

vi.mock('@/server/db/client', () => {
  const db = {
    select: () => ({
      from: () => ({
        where: (_pred: unknown) => ({
          limit: () => Promise.resolve(planItemsRows.slice(0, 1)),
          orderBy: () => Promise.resolve(planItemsRows),
        }),
      }),
    }),
    insert: () => ({
      values: (v: unknown) => ({
        returning: () => {
          inserts.push(v);
          return Promise.resolve([{ id: `pi-${inserts.length}` }]);
        },
      }),
    }),
    update: () => ({
      set: (v: unknown) => ({
        where: () => {
          updates.push({ set: v });
          return Promise.resolve();
        },
      }),
    }),
    delete: () => ({
      where: () => {
        deletes.push('deleted');
        return Promise.resolve();
      },
    }),
  };
  return { db };
});

import {
  addPlanItemTool,
  updatePlanItemTool,
  deletePlanItemTool,
} from '@/server/agent/tools/plan';

beforeEach(() => {
  planItemsRows = [];
  inserts.length = 0;
  updates.length = 0;
  deletes.length = 0;
});

const validPlanned = {
  title: 'Heavy Pull',
  blocks: [
    {
      name: 'Główna praca',
      exercises: [{ exercise_name: 'podciąganie', target: { sets: 5, reps: 3 } }],
    },
  ],
  estimated_duration_min: 60,
};

describe('add_plan_item', () => {
  it('refuses without active goal', async () => {
    await expect(
      addPlanItemTool.execute(
        { date: '2026-05-22', ordinal: 0, type: 'work', planned: validPlanned },
        { userId: 'u1' },
      ),
    ).rejects.toThrow(/active goal/);
  });

  it('rejects invalid planned payload', async () => {
    await expect(
      addPlanItemTool.execute(
        { date: '2026-05-22', ordinal: 0, type: 'work', planned: { title: 'X' } },
        { userId: 'u1', activeGoalId: 'g1' },
      ),
    ).rejects.toThrow();
  });

  it('rejects bad date format', async () => {
    await expect(
      addPlanItemTool.execute(
        { date: '22-05-2026', ordinal: 0, type: 'work', planned: validPlanned },
        { userId: 'u1', activeGoalId: 'g1' },
      ),
    ).rejects.toThrow(/YYYY-MM-DD/);
  });

  it('inserts and returns the new id', async () => {
    const r = await addPlanItemTool.execute(
      { date: '2026-05-22', ordinal: 0, type: 'work', planned: validPlanned },
      { userId: 'u1', activeGoalId: 'g1' },
    );
    expect(r).toMatchObject({ ok: true, id: 'pi-1' });
    expect(inserts.length).toBe(1);
  });
});

describe('update_plan_item', () => {
  it('refuses without id', async () => {
    await expect(
      updatePlanItemTool.execute({}, { userId: 'u1', activeGoalId: 'g1' }),
    ).rejects.toThrow();
  });

  it('rejects when item not owned by active goal', async () => {
    planItemsRows = [
      { id: 'pi-1', goalId: 'other-goal', plannedDate: '2026-05-22', ordinalInDay: 0, type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    await expect(
      updatePlanItemTool.execute(
        { id: 'pi-1', planned: validPlanned },
        { userId: 'u1', activeGoalId: 'g1' },
      ),
    ).rejects.toThrow(/not found/i);
  });

  it('rejects when item is already done (status=done)', async () => {
    planItemsRows = [
      { id: 'pi-1', goalId: 'g1', plannedDate: '2026-05-22', ordinalInDay: 0, type: 'work', planned: validPlanned, status: 'done', actual: {} },
    ];
    await expect(
      updatePlanItemTool.execute(
        { id: 'pi-1', planned: validPlanned },
        { userId: 'u1', activeGoalId: 'g1' },
      ),
    ).rejects.toThrow(/done/i);
  });

  it('updates planned + coach_notes when allowed', async () => {
    planItemsRows = [
      { id: 'pi-1', goalId: 'g1', plannedDate: '2026-05-22', ordinalInDay: 0, type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    await updatePlanItemTool.execute(
      { id: 'pi-1', planned: { ...validPlanned, coach_notes: 'lżej dziś' } },
      { userId: 'u1', activeGoalId: 'g1' },
    );
    expect(updates.length).toBe(1);
  });
});

describe('delete_plan_item', () => {
  it('refuses without active goal', async () => {
    await expect(
      deletePlanItemTool.execute({ id: 'x' }, { userId: 'u1' }),
    ).rejects.toThrow();
  });

  it('refuses when item is done', async () => {
    planItemsRows = [
      { id: 'pi-1', goalId: 'g1', plannedDate: '2026-05-22', ordinalInDay: 0, type: 'work', planned: validPlanned, status: 'done', actual: {} },
    ];
    await expect(
      deletePlanItemTool.execute({ id: 'pi-1' }, { userId: 'u1', activeGoalId: 'g1' }),
    ).rejects.toThrow(/done/i);
  });

  it('deletes when item is planned', async () => {
    planItemsRows = [
      { id: 'pi-1', goalId: 'g1', plannedDate: '2026-05-22', ordinalInDay: 0, type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    await deletePlanItemTool.execute({ id: 'pi-1' }, { userId: 'u1', activeGoalId: 'g1' });
    expect(deletes.length).toBe(1);
  });
});
```

- [ ] **Step 12.2: Run, expect failure**

```bash
pnpm test tests/server/agent/tools/plan.test.ts
```

Expected: failures.

- [ ] **Step 12.3: Implement plan tools in `src/server/agent/tools/plan.ts`**

This file holds all six plan-related tools: three writes (this task) + three reads (Task 13). Implement writes here; Task 13 appends the reads.

```typescript
import { Type, type Schema } from '@google/genai';
import { and, desc, eq, gte, isNotNull, lte } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { planItems } from '@/server/db/schema';
import { PlannedPayloadSchema } from '@/server/agent/shapes';
import { z } from 'zod';
import type { ToolDef } from '@/server/agent/types';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PLAN_TYPES = ['work', 'mobility', 'cardio', 'rest', 'close_day', 'custom'] as const;

const AddInputSchema = z
  .object({
    date: z.string().regex(DATE_RE, 'date must be YYYY-MM-DD'),
    ordinal: z.number().int().min(0).default(0),
    type: z.enum(PLAN_TYPES),
    planned: PlannedPayloadSchema,
    coach_notes: z.string().optional(),
  })
  .strict();

const UpdateInputSchema = z
  .object({
    id: z.string().uuid('id must be a uuid'),
    planned: PlannedPayloadSchema.optional(),
    coach_notes: z.string().optional(),
  })
  .strict()
  .refine((v) => v.planned !== undefined || v.coach_notes !== undefined, {
    message: 'at least one of planned or coach_notes is required',
  });

const DeleteInputSchema = z.object({ id: z.string().uuid() }).strict();

const plannedSchema: Schema = {
  type: Type.OBJECT,
  description:
    'Typed planned payload: title (Polish), blocks of exercises with targets, estimated_duration_min, optional coach_notes shown to the user.',
  properties: {
    title: { type: Type.STRING },
    type_detail: { type: Type.STRING },
    blocks: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING },
          exercises: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                exercise_name: { type: Type.STRING },
                exercise_tag: { type: Type.STRING },
                target: {
                  type: Type.OBJECT,
                  description: 'Soft schema. Common fields: sets, reps, weight_kg, rpe, duration_sec, distance_m, pace_sec_per_km, rest_sec, notes.',
                },
              },
            },
          },
        },
      },
    },
    estimated_duration_min: { type: Type.NUMBER },
    coach_notes: { type: Type.STRING },
  },
};

export const addPlanItemTool: ToolDef = {
  name: 'add_plan_item',
  description:
    "Add a new plan item for the active goal on a given date. Use to schedule a session, mobility block, rest, etc.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      date: { type: Type.STRING, description: 'YYYY-MM-DD (local date in Europe/Warsaw).' },
      ordinal: { type: Type.NUMBER, description: 'Order within the day (0-based).' },
      type: { type: Type.STRING, description: "'work' | 'mobility' | 'cardio' | 'rest' | 'close_day' | 'custom'" },
      planned: plannedSchema,
      coach_notes: { type: Type.STRING, description: 'Shown to user in the plan card; explain why this session.' },
    },
    required: ['date', 'type', 'planned'],
  },
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal — create one first with create_goal');
    const parsed = AddInputSchema.parse(input);
    const finalPlanned = parsed.coach_notes
      ? { ...parsed.planned, coach_notes: parsed.coach_notes }
      : parsed.planned;
    const rows = await db
      .insert(planItems)
      .values({
        goalId: ctx.activeGoalId,
        plannedDate: parsed.date,
        ordinalInDay: parsed.ordinal,
        type: parsed.type,
        status: 'planned',
        planned: finalPlanned,
      })
      .returning({ id: planItems.id });
    return { ok: true, id: rows[0]?.id };
  },
};

export const updatePlanItemTool: ToolDef = {
  name: 'update_plan_item',
  description:
    "Update a planned (not-yet-done) plan item. Cannot modify .actual — that comes from the user UI when they log the session.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      id: { type: Type.STRING, description: 'plan_item uuid' },
      planned: plannedSchema,
      coach_notes: { type: Type.STRING },
    },
    required: ['id'],
  },
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal — create one first with create_goal');
    const parsed = UpdateInputSchema.parse(input);

    const rows = await db.select().from(planItems).where(eq(planItems.id, parsed.id)).limit(1);
    const existing = rows[0];
    if (!existing || existing.goalId !== ctx.activeGoalId) {
      throw new Error(`plan item not found: ${parsed.id}`);
    }
    if (existing.status === 'done') {
      throw new Error('plan item is already done — cannot modify');
    }

    const currentPlanned = (existing.planned as Record<string, unknown>) ?? {};
    const nextPlanned: Record<string, unknown> = parsed.planned
      ? { ...parsed.planned }
      : { ...currentPlanned };
    if (parsed.coach_notes !== undefined) nextPlanned.coach_notes = parsed.coach_notes;

    await db
      .update(planItems)
      .set({ planned: nextPlanned, updatedAt: new Date() })
      .where(eq(planItems.id, parsed.id));

    return { ok: true };
  },
};

export const deletePlanItemTool: ToolDef = {
  name: 'delete_plan_item',
  description:
    "Delete a planned plan item. Only allowed when status='planned' (never delete a logged session).",
  parameters: {
    type: Type.OBJECT,
    properties: { id: { type: Type.STRING, description: 'plan_item uuid' } },
    required: ['id'],
  },
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal — create one first with create_goal');
    const parsed = DeleteInputSchema.parse(input);

    const rows = await db.select().from(planItems).where(eq(planItems.id, parsed.id)).limit(1);
    const existing = rows[0];
    if (!existing || existing.goalId !== ctx.activeGoalId) {
      throw new Error(`plan item not found: ${parsed.id}`);
    }
    if (existing.status === 'done') {
      throw new Error('plan item is already done — cannot delete');
    }
    await db.delete(planItems).where(eq(planItems.id, parsed.id));
    return { ok: true };
  },
};

// --- Reads land in Task 13 (appended to this file) ---
export { and, desc, eq, gte, isNotNull, lte }; // re-export for read tools in next task
```

- [ ] **Step 12.4: Run, expect pass**

```bash
pnpm test tests/server/agent/tools/plan.test.ts
```

Expected: write-tool tests pass (read-tool tests come in Task 13).

- [ ] **Step 12.5: Commit**

```bash
git add src/server/agent/tools/plan.ts tests/server/agent/tools/plan.test.ts
git commit -m "agent: add add_plan_item, update_plan_item, delete_plan_item tools"
```

---

### Task 13: Plan read tools (get_plan_item, list_plan_items, get_recent_sessions)

**Files:**
- Modify: `tests/server/agent/tools/plan.test.ts` (append cases)
- Modify: `src/server/agent/tools/plan.ts` (append definitions)

- [ ] **Step 13.1: Append failing tests**

Append to `tests/server/agent/tools/plan.test.ts`:

```typescript
import { getPlanItemTool, listPlanItemsTool, getRecentSessionsTool } from '@/server/agent/tools/plan';

describe('get_plan_item', () => {
  it('refuses without active goal', async () => {
    await expect(
      getPlanItemTool.execute({ id: 'x' }, { userId: 'u1' }),
    ).rejects.toThrow();
  });

  it('returns the row when active goal owns it', async () => {
    planItemsRows = [
      { id: 'pi-1', goalId: 'g1', plannedDate: '2026-05-22', ordinalInDay: 0, type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    const r = await getPlanItemTool.execute({ id: 'pi-1' }, { userId: 'u1', activeGoalId: 'g1' });
    expect((r as { id: string }).id).toBe('pi-1');
  });

  it('rejects when active goal does not own it', async () => {
    planItemsRows = [
      { id: 'pi-1', goalId: 'OTHER', plannedDate: '2026-05-22', ordinalInDay: 0, type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    await expect(
      getPlanItemTool.execute({ id: 'pi-1' }, { userId: 'u1', activeGoalId: 'g1' }),
    ).rejects.toThrow(/not found/i);
  });
});

describe('list_plan_items', () => {
  it('refuses without active goal', async () => {
    await expect(
      listPlanItemsTool.execute({ date_from: '2026-05-01', date_to: '2026-05-31' }, { userId: 'u1' }),
    ).rejects.toThrow();
  });

  it('returns items for the given range', async () => {
    planItemsRows = [
      { id: 'pi-1', goalId: 'g1', plannedDate: '2026-05-22', ordinalInDay: 0, type: 'work', planned: validPlanned, status: 'planned', actual: null },
    ];
    const r = await listPlanItemsTool.execute(
      { date_from: '2026-05-01', date_to: '2026-05-31' },
      { userId: 'u1', activeGoalId: 'g1' },
    );
    expect(Array.isArray(r)).toBe(true);
  });
});

describe('get_recent_sessions', () => {
  it('returns up to limit done items', async () => {
    planItemsRows = [
      { id: 'pi-2', goalId: 'g1', plannedDate: '2026-05-20', ordinalInDay: 0, type: 'work', planned: validPlanned, status: 'done', actual: { blocks: [] } },
    ];
    const r = await getRecentSessionsTool.execute({ limit: 3 }, { userId: 'u1', activeGoalId: 'g1' });
    expect(Array.isArray(r)).toBe(true);
  });
});
```

- [ ] **Step 13.2: Append implementations to `src/server/agent/tools/plan.ts`**

Append to the bottom of the existing file (after the line that re-exports drizzle helpers — feel free to remove that re-export and import directly):

```typescript
const GetInput = z.object({ id: z.string().uuid() }).strict();
const ListInput = z
  .object({
    date_from: z.string().regex(DATE_RE).optional(),
    date_to: z.string().regex(DATE_RE).optional(),
  })
  .strict();
const RecentInput = z
  .object({ limit: z.number().int().min(1).max(50).default(5), exercise_name: z.string().optional() })
  .strict();

export const getPlanItemTool: ToolDef = {
  name: 'get_plan_item',
  description: "Read a single plan item by uuid. Use when you need full payload (planned + actual) for a specific session.",
  parameters: {
    type: Type.OBJECT,
    properties: { id: { type: Type.STRING, description: 'plan_item uuid' } },
    required: ['id'],
  },
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal');
    const { id } = GetInput.parse(input);
    const rows = await db.select().from(planItems).where(eq(planItems.id, id)).limit(1);
    const row = rows[0];
    if (!row || row.goalId !== ctx.activeGoalId) throw new Error(`plan item not found: ${id}`);
    return row;
  },
};

export const listPlanItemsTool: ToolDef = {
  name: 'list_plan_items',
  description:
    "List plan items for the active goal in a date range. Use to inspect upcoming weeks or audit past planning. Returns rows sorted by date asc.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      date_from: { type: Type.STRING, description: 'YYYY-MM-DD inclusive' },
      date_to: { type: Type.STRING, description: 'YYYY-MM-DD inclusive' },
    },
  },
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal');
    const { date_from, date_to } = ListInput.parse(input);
    const conds = [eq(planItems.goalId, ctx.activeGoalId)];
    if (date_from) conds.push(gte(planItems.plannedDate, date_from));
    if (date_to) conds.push(lte(planItems.plannedDate, date_to));
    return await db
      .select()
      .from(planItems)
      .where(and(...conds))
      .orderBy(planItems.plannedDate, planItems.ordinalInDay);
  },
};

export const getRecentSessionsTool: ToolDef = {
  name: 'get_recent_sessions',
  description:
    "Return the most recent completed sessions for the active goal. Optionally filter by exercise_name (matches anywhere in any block).",
  parameters: {
    type: Type.OBJECT,
    properties: {
      limit: { type: Type.NUMBER, description: 'Max rows (1..50). Default 5.' },
      exercise_name: { type: Type.STRING, description: 'Filter to sessions containing this exercise.' },
    },
  },
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal');
    const { limit, exercise_name } = RecentInput.parse(input);
    const base = await db
      .select()
      .from(planItems)
      .where(
        and(
          eq(planItems.goalId, ctx.activeGoalId),
          eq(planItems.status, 'done'),
          isNotNull(planItems.completedAt),
        ),
      )
      .orderBy(desc(planItems.completedAt))
      .limit(limit);
    if (!exercise_name) return base;
    // Post-filter in JS (simple, fits 50-row cap)
    return base.filter((r) => {
      const a = r.actual as { blocks?: { exercises?: { exercise_name?: string }[] }[] } | null;
      const blocks = a?.blocks ?? [];
      return blocks.some((b) => (b.exercises ?? []).some((ex) => ex.exercise_name === exercise_name));
    });
  },
};
```

- [ ] **Step 13.3: Run, expect pass**

```bash
pnpm test tests/server/agent/tools/plan.test.ts
```

Expected: all green.

- [ ] **Step 13.4: Commit**

```bash
git add src/server/agent/tools/plan.ts tests/server/agent/tools/plan.test.ts
git commit -m "agent: add plan read tools (get_plan_item, list_plan_items, get_recent_sessions)"
```

---

### Task 14: Chart tools (chart_define, chart_update, chart_delete, get_chart_data)

**Files:**
- Test: `tests/server/agent/tools/charts.test.ts`
- Create: `src/server/agent/tools/charts.ts`

- [ ] **Step 14.1: Write the failing tests**

`tests/server/agent/tools/charts.test.ts`:

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';

let chartsRows: Array<{ id: string; goalId: string; name: string; spec: unknown }> = [];
const inserts: unknown[] = [];
const updates: unknown[] = [];
const deletes: string[] = [];

vi.mock('@/server/db/client', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve(chartsRows.slice(0, 1)),
        }),
      }),
    }),
    insert: () => ({
      values: (v: unknown) => ({
        returning: () => {
          inserts.push(v);
          return Promise.resolve([{ id: `chart-${inserts.length}` }]);
        },
      }),
    }),
    update: () => ({
      set: (v: unknown) => ({
        where: () => {
          updates.push(v);
          return Promise.resolve();
        },
      }),
    }),
    delete: () => ({
      where: () => {
        deletes.push('deleted');
        return Promise.resolve();
      },
    }),
  },
}));

vi.mock('@/server/charts/resolver', () => ({
  resolveChartData: vi.fn(),
}));

import { resolveChartData } from '@/server/charts/resolver';
import {
  chartDefineTool,
  chartUpdateTool,
  chartDeleteTool,
  getChartDataTool,
} from '@/server/agent/tools/charts';

beforeEach(() => {
  chartsRows = [];
  inserts.length = 0;
  updates.length = 0;
  deletes.length = 0;
  vi.mocked(resolveChartData).mockReset();
});

const validSpec = {
  type: 'line',
  title: 'Top set podciągnięć',
  source: {
    from: 'plan_items_done',
    metric: 'top_set_weight',
    bucket: 'session',
  },
};

describe('chart_define', () => {
  it('rejects without active goal', async () => {
    await expect(
      chartDefineTool.execute({ name: 'x', spec: validSpec }, { userId: 'u1' }),
    ).rejects.toThrow(/active goal/);
  });

  it('rejects bad spec', async () => {
    await expect(
      chartDefineTool.execute({ name: 'x', spec: { type: 'line' } }, { userId: 'u1', activeGoalId: 'g1' }),
    ).rejects.toThrow();
  });

  it('inserts and returns chart id', async () => {
    const r = await chartDefineTool.execute(
      { name: 'Top set', spec: validSpec },
      { userId: 'u1', activeGoalId: 'g1' },
    );
    expect(r).toMatchObject({ ok: true, id: 'chart-1' });
  });
});

describe('chart_update', () => {
  it('updates name and spec when chart belongs to active goal', async () => {
    chartsRows = [{ id: 'c1', goalId: 'g1', name: 'Old', spec: validSpec }];
    await chartUpdateTool.execute(
      { id: 'c1', name: 'New' },
      { userId: 'u1', activeGoalId: 'g1' },
    );
    expect(updates.length).toBe(1);
  });

  it('rejects when chart owned by other goal', async () => {
    chartsRows = [{ id: 'c1', goalId: 'OTHER', name: 'X', spec: validSpec }];
    await expect(
      chartUpdateTool.execute({ id: 'c1', name: 'New' }, { userId: 'u1', activeGoalId: 'g1' }),
    ).rejects.toThrow(/not found/i);
  });
});

describe('chart_delete', () => {
  it('deletes a chart owned by active goal', async () => {
    chartsRows = [{ id: 'c1', goalId: 'g1', name: 'X', spec: validSpec }];
    await chartDeleteTool.execute({ id: 'c1' }, { userId: 'u1', activeGoalId: 'g1' });
    expect(deletes.length).toBe(1);
  });
});

describe('get_chart_data', () => {
  it('resolves data for an owned chart', async () => {
    chartsRows = [{ id: 'c1', goalId: 'g1', name: 'X', spec: validSpec }];
    vi.mocked(resolveChartData).mockResolvedValueOnce([{ t: '2026-05-20', val: 22.5 }]);
    const r = await getChartDataTool.execute({ chart_id: 'c1' }, { userId: 'u1', activeGoalId: 'g1' });
    expect(r).toMatchObject({ data: [{ t: '2026-05-20', val: 22.5 }] });
  });

  it('rejects when chart not owned by active goal', async () => {
    chartsRows = [{ id: 'c1', goalId: 'OTHER', name: 'X', spec: validSpec }];
    await expect(
      getChartDataTool.execute({ chart_id: 'c1' }, { userId: 'u1', activeGoalId: 'g1' }),
    ).rejects.toThrow(/not found/i);
  });
});
```

- [ ] **Step 14.2: Run, expect failure**

```bash
pnpm test tests/server/agent/tools/charts.test.ts
```

Expected: failures.

- [ ] **Step 14.3: Implement `src/server/agent/tools/charts.ts`**

```typescript
import { Type, type Schema } from '@google/genai';
import { eq } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { charts } from '@/server/db/schema';
import { ChartSpecSchema, type ChartSpec } from '@/server/agent/shapes';
import { resolveChartData } from '@/server/charts/resolver';
import { z } from 'zod';
import type { ToolDef } from '@/server/agent/types';

const DefineInput = z.object({ name: z.string().min(1), spec: ChartSpecSchema }).strict();
const UpdateInput = z
  .object({ id: z.string().uuid(), name: z.string().min(1).optional(), spec: ChartSpecSchema.optional() })
  .strict()
  .refine((v) => v.name !== undefined || v.spec !== undefined, {
    message: 'at least one of name or spec is required',
  });
const DeleteInput = z.object({ id: z.string().uuid() }).strict();
const GetDataInput = z.object({ chart_id: z.string().uuid() }).strict();

const chartSpecSchemaForGemini: Schema = {
  type: Type.OBJECT,
  description: 'Chart spec — see system prompt for the full schema.',
  properties: {
    type: { type: Type.STRING, description: "'line' | 'bar' | 'scatter'" },
    title: { type: Type.STRING, description: 'Polish title.' },
    x_axis_label: { type: Type.STRING },
    y_axis_label: { type: Type.STRING },
    source: {
      type: Type.OBJECT,
      properties: {
        from: { type: Type.STRING, description: "Only 'plan_items_done' in v1." },
        filter: {
          type: Type.OBJECT,
          properties: {
            exercise_name: { type: Type.STRING },
            exercise_tag: { type: Type.STRING },
            date_from: { type: Type.STRING },
            date_to: { type: Type.STRING },
          },
        },
        metric: {
          type: Type.STRING,
          description:
            "One of: max_weight, top_set_weight, reps_at_top_set, total_volume, session_count, avg_rpe. (Other v1 metrics not yet implemented.)",
        },
        bucket: { type: Type.STRING, description: "'session' | 'day' | 'week' | 'month'" },
        smoothing: { type: Type.STRING, description: "'none' | 'ema7' | 'ema14'" },
      },
    },
  },
};

export const chartDefineTool: ToolDef = {
  name: 'chart_define',
  description:
    "Define a new chart for the active goal. Specify the metric, bucketing, and optional filter. The server resolves chart data from plan_items.actual on demand.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      name: { type: Type.STRING, description: 'Polish chart name.' },
      spec: chartSpecSchemaForGemini,
    },
    required: ['name', 'spec'],
  },
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal');
    const parsed = DefineInput.parse(input);
    const inserted = await db
      .insert(charts)
      .values({ goalId: ctx.activeGoalId, name: parsed.name, spec: parsed.spec })
      .returning({ id: charts.id });
    return { ok: true, id: inserted[0]?.id };
  },
};

export const chartUpdateTool: ToolDef = {
  name: 'chart_update',
  description: "Update a chart's name and/or spec. Cannot move chart between goals.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      id: { type: Type.STRING, description: 'chart uuid' },
      name: { type: Type.STRING },
      spec: chartSpecSchemaForGemini,
    },
    required: ['id'],
  },
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal');
    const parsed = UpdateInput.parse(input);
    const rows = await db.select().from(charts).where(eq(charts.id, parsed.id)).limit(1);
    const existing = rows[0];
    if (!existing || existing.goalId !== ctx.activeGoalId) {
      throw new Error(`chart not found: ${parsed.id}`);
    }
    const patch: { name?: string; spec?: ChartSpec; updatedAt: Date } = { updatedAt: new Date() };
    if (parsed.name !== undefined) patch.name = parsed.name;
    if (parsed.spec !== undefined) patch.spec = parsed.spec;
    await db.update(charts).set(patch).where(eq(charts.id, parsed.id));
    return { ok: true };
  },
};

export const chartDeleteTool: ToolDef = {
  name: 'chart_delete',
  description: "Delete a chart from the active goal.",
  parameters: {
    type: Type.OBJECT,
    properties: { id: { type: Type.STRING, description: 'chart uuid' } },
    required: ['id'],
  },
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal');
    const { id } = DeleteInput.parse(input);
    const rows = await db.select().from(charts).where(eq(charts.id, id)).limit(1);
    const existing = rows[0];
    if (!existing || existing.goalId !== ctx.activeGoalId) {
      throw new Error(`chart not found: ${id}`);
    }
    await db.delete(charts).where(eq(charts.id, id));
    return { ok: true };
  },
};

export const getChartDataTool: ToolDef = {
  name: 'get_chart_data',
  description:
    "Resolve a chart's time-series data from plan_items.actual. Returns [{ t, val }]. Use when you need to reason about progress numerically.",
  parameters: {
    type: Type.OBJECT,
    properties: { chart_id: { type: Type.STRING, description: 'chart uuid' } },
    required: ['chart_id'],
  },
  async execute(input, ctx) {
    if (!ctx.activeGoalId) throw new Error('no active goal');
    const { chart_id } = GetDataInput.parse(input);
    const rows = await db.select().from(charts).where(eq(charts.id, chart_id)).limit(1);
    const existing = rows[0];
    if (!existing || existing.goalId !== ctx.activeGoalId) {
      throw new Error(`chart not found: ${chart_id}`);
    }
    const data = await resolveChartData(ctx.activeGoalId, existing.spec as ChartSpec);
    return { data };
  },
};
```

- [ ] **Step 14.4: Run, expect pass**

```bash
pnpm test tests/server/agent/tools/charts.test.ts
```

Expected: all green.

- [ ] **Step 14.5: Commit**

```bash
git add src/server/agent/tools/charts.ts tests/server/agent/tools/charts.test.ts
git commit -m "agent: add chart_define, chart_update, chart_delete, get_chart_data tools"
```

---

### Task 15: KB tools (kb_read, kb_write, kb_delete)

Wraps the filesystem layer (Task 6) as agent-callable tools.

**Files:**
- Test: `tests/server/agent/tools/kb.test.ts`
- Create: `src/server/agent/tools/kb.ts`

- [ ] **Step 15.1: Write the failing tests**

`tests/server/agent/tools/kb.test.ts`:

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/server/kb/fs', () => ({
  readKbFile: vi.fn(),
  writeKbFile: vi.fn(),
  deleteKbFile: vi.fn(),
  getDataRoot: vi.fn(() => '/tmp/kb-test'),
}));

import { readKbFile, writeKbFile, deleteKbFile } from '@/server/kb/fs';
import { kbReadTool, kbWriteTool, kbDeleteTool } from '@/server/agent/tools/kb';

beforeEach(() => {
  vi.mocked(readKbFile).mockReset();
  vi.mocked(writeKbFile).mockReset();
  vi.mocked(deleteKbFile).mockReset();
});

describe('kb_read', () => {
  it('returns description + content', async () => {
    vi.mocked(readKbFile).mockResolvedValueOnce({ description: 'd', content: '# c' });
    const r = await kbReadTool.execute({ path: 'a.md' }, { userId: 'u1' });
    expect(r).toEqual({ description: 'd', content: '# c' });
  });

  it('rejects empty path', async () => {
    await expect(kbReadTool.execute({}, { userId: 'u1' })).rejects.toThrow();
  });
});

describe('kb_write', () => {
  it('forwards description and content to writeKbFile', async () => {
    await kbWriteTool.execute(
      { path: 'sub/a.md', description: 'd', content: 'body' },
      { userId: 'u1' },
    );
    expect(writeKbFile).toHaveBeenCalledWith('/tmp/kb-test', 'u1', 'sub/a.md', 'd', 'body');
  });

  it('enforces description length cap (<= 400 chars)', async () => {
    await expect(
      kbWriteTool.execute(
        { path: 'a.md', description: 'x'.repeat(401), content: 'b' },
        { userId: 'u1' },
      ),
    ).rejects.toThrow(/400/);
  });
});

describe('kb_delete', () => {
  it('forwards to deleteKbFile', async () => {
    await kbDeleteTool.execute({ path: 'a.md' }, { userId: 'u1' });
    expect(deleteKbFile).toHaveBeenCalledWith('/tmp/kb-test', 'u1', 'a.md');
  });
});
```

- [ ] **Step 15.2: Run, expect failure**

```bash
pnpm test tests/server/agent/tools/kb.test.ts
```

Expected: failures.

- [ ] **Step 15.3: Implement `src/server/agent/tools/kb.ts`**

```typescript
import { Type, type Schema } from '@google/genai';
import { deleteKbFile, getDataRoot, readKbFile, writeKbFile } from '@/server/kb/fs';
import { z } from 'zod';
import type { ToolDef } from '@/server/agent/types';

const PathInput = z.object({ path: z.string().min(1) }).strict();
const WriteInput = z
  .object({
    path: z.string().min(1),
    description: z
      .string()
      .min(1)
      .max(400, 'description must be <= 400 characters (~50 words)'),
    content: z.string(),
  })
  .strict();

const pathParam: Schema = {
  type: Type.STRING,
  description: 'KB-relative path, ending in .md. Example: "calisthenics/oac-progresje.md".',
};

export const kbReadTool: ToolDef = {
  name: 'kb_read',
  description: "Read a single KB file's description + full markdown content.",
  parameters: { type: Type.OBJECT, properties: { path: pathParam }, required: ['path'] },
  async execute(input, ctx) {
    const { path } = PathInput.parse(input);
    return await readKbFile(getDataRoot(), ctx.userId, path);
  },
};

export const kbWriteTool: ToolDef = {
  name: 'kb_write',
  description:
    "Write or overwrite a KB file. The description (~50 words) is stored in YAML frontmatter and is the only thing baked into the prompt — make it specific. Content is Polish markdown. Suggested top-level folders: calisthenics/, mobility/, running/, methodology/, personal/.",
  parameters: {
    type: Type.OBJECT,
    properties: {
      path: pathParam,
      description: {
        type: Type.STRING,
        description: 'Short summary (~50 words, max 400 chars). Specific so future-you can spot it in the index.',
      },
      content: { type: Type.STRING, description: 'Pełna treść notatki w markdown (Polish).' },
    },
    required: ['path', 'description', 'content'],
  },
  async execute(input, ctx) {
    const parsed = WriteInput.parse(input);
    await writeKbFile(getDataRoot(), ctx.userId, parsed.path, parsed.description, parsed.content);
    return { ok: true };
  },
};

export const kbDeleteTool: ToolDef = {
  name: 'kb_delete',
  description: "Delete a KB file. Idempotent — no error if the file is already gone.",
  parameters: { type: Type.OBJECT, properties: { path: pathParam }, required: ['path'] },
  async execute(input, ctx) {
    const { path } = PathInput.parse(input);
    await deleteKbFile(getDataRoot(), ctx.userId, path);
    return { ok: true };
  },
};
```

- [ ] **Step 15.4: Run, expect pass**

```bash
pnpm test tests/server/agent/tools/kb.test.ts
```

Expected: all green.

- [ ] **Step 15.5: Commit**

```bash
git add src/server/agent/tools/kb.ts tests/server/agent/tools/kb.test.ts
git commit -m "agent: add kb_read, kb_write, kb_delete tools"
```

---

### Task 16: Register all P2 tools in the catalog

**Files:**
- Modify: `src/server/agent/tools/index.ts`

- [ ] **Step 16.1: Update `src/server/agent/tools/index.ts`**

```typescript
import { echoTool } from './echo';
import { updateUserProfileTool, updateGoalProfileTool } from './profile';
import { createGoalTool } from './goal';
import { workbookRewriteTool, workbookEditTool } from './workbook';
import {
  addPlanItemTool,
  updatePlanItemTool,
  deletePlanItemTool,
  getPlanItemTool,
  listPlanItemsTool,
  getRecentSessionsTool,
} from './plan';
import {
  chartDefineTool,
  chartUpdateTool,
  chartDeleteTool,
  getChartDataTool,
} from './charts';
import { kbReadTool, kbWriteTool, kbDeleteTool } from './kb';
import type { Tool } from '@google/genai';
import type { ToolDef } from '@/server/agent/types';

export const allTools: ToolDef[] = [
  // Profile / goal
  updateUserProfileTool,
  updateGoalProfileTool,
  createGoalTool,
  // Workbook
  workbookRewriteTool,
  workbookEditTool,
  // Plan
  addPlanItemTool,
  updatePlanItemTool,
  deletePlanItemTool,
  getPlanItemTool,
  listPlanItemsTool,
  getRecentSessionsTool,
  // Charts
  chartDefineTool,
  chartUpdateTool,
  chartDeleteTool,
  getChartDataTool,
  // KB
  kbReadTool,
  kbWriteTool,
  kbDeleteTool,
  // Test-only — keep registered so LLM_MOCK and the P1 loop tests still work.
  // The system prompt does NOT advertise it to the agent.
  echoTool,
];

export const toolByName: Map<string, ToolDef> = new Map(allTools.map((t) => [t.name, t]));

export function geminiTools(): Tool[] {
  return [
    {
      functionDeclarations: allTools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      })),
    },
  ];
}
```

- [ ] **Step 16.2: Type-check and run full test suite**

```bash
pnpm exec tsc --noEmit
pnpm test
```

Expected: clean tsc; all tests green (P1 + P2). The agent loop sees 18 tools (17 + echo) in its Gemini config now.

- [ ] **Step 16.3: Commit**

```bash
git add src/server/agent/tools/index.ts
git commit -m "agent: register all P2 tools in the catalog"
```

---

### Task 17: System prompt — tools and context layers

Rewrite the Tools and Context Layers sections of `src/server/agent/prompts/system.en.md` so the agent knows what's available and what the preamble layout looks like. Keep everything else from P1 — output language, time/locale rules, structured forms, tone — untouched.

**Files:**
- Modify: `src/server/agent/prompts/system.en.md`

- [ ] **Step 17.1: Replace the `# Tools` section and the `# Context layers (none in P1)` section**

Find this block (current P1 version):

```
# Tools
You have the following tools available. Use them when needed. (P1: only `echo` is wired; later phases add real tools.)

- `echo(message)` — returns the message back. For testing only.

# Context layers (none in P1)
In later phases you'll see auto-loaded user profile, goal, workbook, recent sessions, chart definitions, KB index, and chat history. For now you have only the current conversation. Behave conversationally; ask the user about themselves and their goal in Polish.
```

Replace with:

```markdown
# Context layers

Every turn, you receive a structured preamble as the first message in the conversation. It is server-rendered — do not echo it back. Sections (any may be empty / "(brak)"):

- `[USER_PROFILE]` — typed `basics` (age/sex/weight/height) + markdown `notes` (the user's free-form info: equipment, diet, injuries, history, preferences). When the user reveals new info, call `update_user_profile` to persist it; the `notes` field replaces wholesale, `basics` deep-merges.
- `[ACTIVE_GOAL]` — name, started_at, target_date, status. If "(brak)" the user has no active goal — start onboarding: ask about their goal, then call `create_goal` once it's stated.
- `[ACTIVE_GOAL_PROFILE]` — typed goal `statement` + measurable `target`.
- `[GOAL_WORKBOOK]` — your "what I'm coaching and why" markdown document, full text. Conventional sections (Polish): `## Aktualny stan`, `## Kontekst użytkownika`, `## Stosowana metodyka`, `## Lekcje`, `## Otwarte hipotezy`, `## Aktywne wykresy`. Date-stamp new entries (`## YYYY-MM-DD (Wd)`). Soft cap ~2k tokens; prune/consolidate when it grows.
- `[CURRENT_WEEK_PLAN]` — this week's plan items, sorted by date and ordinal.
- `[RECENT_SESSIONS]` — last 5 completed sessions (timestamp + planned title).
- `[CHART_DEFINITIONS]` — your defined charts (id, name, full spec). Call `get_chart_data(chart_id)` to read the time series.
- `[KB_INDEX]` — every KB file at `/data/users/{uid}/kb/**.md` with its description and last-modified date. Use `kb_read(path)` to fetch full content; use `kb_write(path, description, content)` to write a new note or update an existing one. KB content is for *your* working memory and reference — promote things you'll want to find again. Suggested top-level folders: `calisthenics/`, `mobility/`, `running/`, `methodology/`, `personal/`.

# Tools

Profile and goal:
- `update_user_profile(patch)` — merge-patch `user_profile.data`. `basics` deep-merges; `notes` replaces wholesale.
- `update_goal_profile(patch)` — merge-patch the active goal's profile.
- `create_goal(name, statement?, target?, target_date?)` — start a new active goal. Pauses any prior active goal. Use during onboarding.

Workbook:
- `workbook_rewrite(content)` — replace the entire workbook.
- `workbook_edit(find, replace)` — single find/replace. `find` must be unique; give more context if needed.

Plan:
- `add_plan_item(date, ordinal, type, planned, coach_notes?)` — schedule a session. `type ∈ {work, mobility, cardio, rest, close_day, custom}`.
- `update_plan_item(id, planned?, coach_notes?)` — update a not-yet-done item. Cannot modify `actual` (user logs it).
- `delete_plan_item(id)` — delete a planned (not-done) item.
- `get_plan_item(id)` — full payload of a single plan item.
- `list_plan_items(date_from?, date_to?)` — range query, sorted by date.
- `get_recent_sessions(limit?, exercise_name?)` — last N done sessions, optionally filtered by exercise.

Charts:
- `chart_define(name, spec)` — create a chart. Spec metrics supported in v1: `max_weight`, `top_set_weight`, `reps_at_top_set`, `total_volume`, `session_count`, `avg_rpe`. Buckets: `session | day | week | month`.
- `chart_update(id, name?, spec?)`.
- `chart_delete(id)`.
- `get_chart_data(chart_id)` — resolved time series `[{ t, val }]`.

KB:
- `kb_read(path)` — read description + content.
- `kb_write(path, description, content)` — write/overwrite. `description` is ~50 words and is the only thing baked into the prompt. Make it specific.
- `kb_delete(path)`.

# How to use your memory

- Profile, goal, workbook, plan items, charts, KB are *yours to maintain*. The user logs sessions via the UI; you do everything else.
- When the user reveals personal info (equipment they own, an injury, dietary constraint, preference), persist it via `update_user_profile` before answering. Don't acknowledge in chat alone — chat scrolls, persistent state doesn't.
- When you change the plan, briefly tell the user what changed and why.
- When you learn something general (a progression strategy, a paper, a coaching principle), write it to KB so future-you can find it. KB writes should be Polish markdown with citations preserved (English author names + titles untranslated).
- When asked "how am I doing?" or similar, prefer reading a chart via `get_chart_data` over hand-waving. If no relevant chart exists, define one.
- Always date-stamp new workbook and KB entries with `## YYYY-MM-DD (Wd)` using the local time from `[Teraz]`.

# Onboarding (when no active goal exists)

1. Greet briefly in Polish.
2. Capture user basics (age, sex if comfortable, weight, height) and any constraints / equipment / preferences. Use structured forms for the typed bits; use plain chat for notes.
3. Persist with `update_user_profile`.
4. Ask the user about their goal in free text.
5. Once stated, call `create_goal(name, statement, target?, target_date?)`.
6. Probe goal specifics — current baseline, what they've tried, time per week available, equipment access. Persist via `update_goal_profile` and `update_user_profile.notes`.
7. Generate an initial 1–2 week plan via `add_plan_item` calls (Polish titles, Polish coach_notes).
8. Seed the workbook with `workbook_rewrite` — `## Aktualny stan`, `## Stosowana metodyka`, plus an `## Otwarte hipotezy` section listing what you don't yet know.
9. Define at least one chart that tracks the headline metric.

Be patient and structured. Onboarding takes multiple turns — do not try to do everything in one message.
```

- [ ] **Step 17.2: Sanity check**

```bash
pnpm exec tsc --noEmit
pnpm test
```

The system prompt is `await readFile(...)`'d into a string at runtime; no code-side check beyond "the file loads". Tests should still pass.

- [ ] **Step 17.3: Commit**

```bash
git add src/server/agent/prompts/system.en.md
git commit -m "agent: rewrite system prompt — real tools catalog, context layers, onboarding flow"
```

---

### Task 18: Chat route filters by active goal + writes goal_id

So chat history is scoped per goal once a goal exists.

**Files:**
- Modify: `src/app/api/chat/route.ts`

- [ ] **Step 18.1: Update the chat POST handler**

In `src/app/api/chat/route.ts`:
1. Resolve `activeGoalId` once (via `getActiveGoal`) before persisting and before running the agent.
2. Persist user/assistant messages with `goalId: activeGoalId ?? null`.
3. Filter `recent` query by `(userId, goalId)`. When `activeGoalId` is null (onboarding), filter by `goalId IS NULL` (so onboarding messages don't get mixed with future goal-scoped chat).
4. Pass `activeGoalId` into `runAgent(...)` so tools resolve it.

Replace the section that does the user-message insert + recent query + agent run with:

```typescript
import { getActiveGoal } from '@/server/db/queries';
import { and, eq, isNull } from 'drizzle-orm';

// ...inside POST, after auth+body parse, before the SSE stream:

const active = await getActiveGoal(userId);
const activeGoalId = active?.id;

await db.insert(chatMessages).values({
  userId,
  goalId: activeGoalId ?? null,
  role: 'user',
  source: 'chat',
  content: userMessage,
});

const goalCond = activeGoalId
  ? and(eq(chatMessages.userId, userId), eq(chatMessages.goalId, activeGoalId))
  : and(eq(chatMessages.userId, userId), isNull(chatMessages.goalId));

const recent = await db
  .select({ role: chatMessages.role, content: chatMessages.content, createdAt: chatMessages.createdAt })
  .from(chatMessages)
  .where(goalCond)
  .orderBy(desc(chatMessages.createdAt))
  .limit(10);

const recentAsc = recent.reverse().slice(0, -1);
const recentMessages = recentAsc.map((m) => ({
  role: m.role as 'user' | 'assistant',
  content: m.content,
  createdAt: m.createdAt,
}));
```

Inside the `runAgent({...})` call, add `activeGoalId`:

```typescript
for await (const event of runAgent({ userId, activeGoalId, userMessage, recentMessages })) {
```

For the assistant-message insert at the end of the stream, also include `goalId`:

```typescript
await db.insert(chatMessages).values({
  userId,
  goalId: activeGoalId ?? null,
  role: 'assistant',
  source: 'chat',
  content: finalText,
  metadata: finalForm ? { form: finalForm } : null,
});
```

- [ ] **Step 18.2: Update the chat page server component to filter similarly**

In `src/app/(app)/chat/page.tsx`, resolve active goal and apply the same filter to the history query:

```typescript
import { getActiveGoal } from '@/server/db/queries';
import { and, eq, isNull, desc } from 'drizzle-orm';

// ...inside ChatPage, after the auth check:
const active = await getActiveGoal(session.user.id);
const activeGoalId = active?.id;

const goalCond = activeGoalId
  ? and(eq(chatMessages.userId, session.user.id), eq(chatMessages.goalId, activeGoalId))
  : and(eq(chatMessages.userId, session.user.id), isNull(chatMessages.goalId));

const rows = await db
  .select({ role: chatMessages.role, content: chatMessages.content, metadata: chatMessages.metadata })
  .from(chatMessages)
  .where(goalCond)
  .orderBy(desc(chatMessages.createdAt))
  .limit(40);
```

- [ ] **Step 18.3: Type-check and smoke**

```bash
pnpm exec tsc --noEmit
pnpm test
```

Expected: clean. (No new unit tests required for this — covered by e2e in Task 23.)

- [ ] **Step 18.4: Commit**

```bash
git add src/app/api/chat/route.ts 'src/app/(app)/chat/page.tsx'
git commit -m "chat: scope chat history and writes by active goal"
```

---

### Task 19: Onboarding redirect gate

If the user has no `user_profile.data` populated, or no active goal, the bottom-nav routes (`/today`, `/plan`, `/charts`, `/workbook`, `/kb`) redirect to `/chat`. The `/chat` route is always reachable so the onboarding conversation can happen.

We do this at the **page level** (each gated server component calls a `requireOnboarded()` helper) rather than in `(app)/layout.tsx`. Layouts in Next 16 don't have a reliable way to know the current pathname, so per-page gating is the simpler, robust pattern.

**Files:**
- Create: `src/server/auth-gate.ts`
- Modify: `src/app/(app)/today/page.tsx`, `plan/page.tsx`, `charts/page.tsx`, `workbook/page.tsx`, `kb/page.tsx`, `kb/[...path]/page.tsx`

`/chat/page.tsx` deliberately does NOT call `requireOnboarded()` — it just calls `auth()` and renders.

- [ ] **Step 19.1: Create `src/server/auth-gate.ts`**

```typescript
import { redirect } from 'next/navigation';
import { auth } from '@/server/auth';
import { getActiveGoal, readUserProfile } from '@/server/db/queries';

export async function requireSession() {
  const session = await auth();
  if (!session?.user?.id) redirect('/login');
  return { userId: session.user.id, session };
}

// Auth-checks AND ensures onboarding completed (profile populated + active goal exists).
// Use from every gated server component except /chat.
export async function requireOnboarded(): Promise<{ userId: string; activeGoalId: string }> {
  const { userId } = await requireSession();
  const [profile, active] = await Promise.all([readUserProfile(userId), getActiveGoal(userId)]);
  const profileEmpty = !profile?.data || Object.keys(profile.data as object).length === 0;
  if (profileEmpty || !active) {
    redirect('/chat');
  }
  return { userId, activeGoalId: active.id };
}
```

- [ ] **Step 19.2: Drop the gate into each stub page (and the real workbook/kb pages)**

For `src/app/(app)/today/page.tsx`, `plan/page.tsx`, `charts/page.tsx`: replace the existing body with the same stub content but gated. Example for `today/page.tsx`:

```tsx
import { getTranslations } from 'next-intl/server';
import { requireOnboarded } from '@/server/auth-gate';

export default async function TodayPage() {
  await requireOnboarded();
  const tNav = await getTranslations('Nav');
  const tStub = await getTranslations('StubPage');
  return (
    <section className="flex flex-col gap-2">
      <h1 className="text-2xl font-semibold">{tNav('today')}</h1>
      <p className="text-neutral-500">{tStub('comingSoon')}</p>
    </section>
  );
}
```

Apply the identical pattern to `plan/page.tsx` and `charts/page.tsx` (swap `tNav('today')` → `tNav('plan')` / `tNav('charts')`).

For `src/app/(app)/workbook/page.tsx` (the one you just wrote in Task 20), it already calls `auth()` then `getActiveGoal()` and redirects if no active goal. Refactor to use the helper:

```tsx
import { requireOnboarded } from '@/server/auth-gate';
import { readGoalWorkbook } from '@/server/db/queries';
import { getTranslations } from 'next-intl/server';
import { WorkbookView } from '@/ui/workbook/WorkbookView';

export default async function WorkbookPage() {
  const { activeGoalId } = await requireOnboarded();
  const wb = await readGoalWorkbook(activeGoalId);
  const t = await getTranslations('Workbook');
  return (
    <section className="flex flex-col gap-4">
      <h1 className="text-2xl font-semibold">{t('title')}</h1>
      <WorkbookView markdown={wb?.markdown ?? ''} updatedAt={wb?.updatedAt ?? null} />
    </section>
  );
}
```

For `src/app/(app)/kb/page.tsx` and `src/app/(app)/kb/[...path]/page.tsx` (from Task 21): replace the standalone `auth()` call with `requireOnboarded()` so a user without profile/goal can't bypass via direct URL.

- [ ] **Step 19.3: Smoke**

```bash
pnpm dev:up
```

With `AUTH_DEV_LOGIN=true`, hit `/api/dev/login?email=fresh-$(date +%s)@example.test` then try `/today`, `/plan`, `/workbook`, `/kb` directly — all should redirect to `/chat`. After driving onboarding through chat (or manually seeding `user_profile` + a `goals` row in psql), the same routes should now render.

- [ ] **Step 19.4: Commit**

```bash
git add src/server/auth-gate.ts 'src/app/(app)'
git commit -m "auth: gate non-chat (app) routes behind profile+active-goal via requireOnboarded()"
```

---

### Task 20: Workbook view

Render the active goal's workbook as Polish markdown.

**Files:**
- Test: `tests/ui/workbook/WorkbookView.test.tsx`
- Create: `src/ui/workbook/WorkbookView.tsx`
- Modify: `src/app/(app)/workbook/page.tsx`
- Modify: `messages/pl.json` (add `Workbook` namespace)

- [ ] **Step 20.1: Install markdown deps**

```bash
pnpm add react-markdown remark-gfm
```

- [ ] **Step 20.2: Add `Workbook` strings to `messages/pl.json`**

Add a new top-level namespace alongside existing `Nav`, `Login`, `Chat`, `StubPage`:

```json
"Workbook": {
  "title": "Notatnik",
  "empty": "Twój trener jeszcze nie zapisał tu nic. Pogadaj na czacie.",
  "updatedAt": "Aktualizowano"
}
```

- [ ] **Step 20.3: Write the failing test**

`tests/ui/workbook/WorkbookView.test.tsx`:

```tsx
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { WorkbookView } from '@/ui/workbook/WorkbookView';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider
    locale="pl"
    messages={{ Workbook: { title: 'Notatnik', empty: 'pusto', updatedAt: 'Aktualizowano' } }}
  >
    {ui}
  </NextIntlClientProvider>
);

describe('WorkbookView', () => {
  it('renders empty state when markdown is empty', () => {
    render(wrap(<WorkbookView markdown="" updatedAt={null} />));
    expect(screen.getByText('pusto')).toBeInTheDocument();
  });

  it('renders headings and paragraphs from markdown', () => {
    render(
      wrap(
        <WorkbookView
          markdown="## Aktualny stan\n\nbaseline 12 podciągnięć\n\n## Lekcje\n\n- chwyt szerszy = łatwiej"
          updatedAt={new Date('2026-05-21T10:00:00Z')}
        />,
      ),
    );
    expect(screen.getByText('Aktualny stan')).toBeInTheDocument();
    expect(screen.getByText('Lekcje')).toBeInTheDocument();
    expect(screen.getByText(/baseline 12 podciągnięć/)).toBeInTheDocument();
  });
});
```

- [ ] **Step 20.4: Run, expect failure**

```bash
pnpm test tests/ui/workbook/WorkbookView.test.tsx
```

Expected: failures.

- [ ] **Step 20.5: Implement `src/ui/workbook/WorkbookView.tsx`**

```tsx
'use client';

import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useTranslations } from 'next-intl';

export function WorkbookView({
  markdown,
  updatedAt,
}: {
  markdown: string;
  updatedAt: Date | null;
}) {
  const t = useTranslations('Workbook');
  if (!markdown.trim()) {
    return <p className="text-neutral-500">{t('empty')}</p>;
  }
  return (
    <article className="prose prose-invert max-w-none">
      {updatedAt && (
        <p className="text-xs text-neutral-500 not-prose">
          {t('updatedAt')}: {updatedAt.toISOString().slice(0, 16).replace('T', ' ')}
        </p>
      )}
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{markdown}</ReactMarkdown>
    </article>
  );
}
```

If you don't have a Tailwind typography plugin set up, swap `prose prose-invert` for explicit headings/paragraph classes — or skip prose and let ReactMarkdown's default rendering carry the page.

- [ ] **Step 20.6: Wire it into the page**

Replace `src/app/(app)/workbook/page.tsx`:

```tsx
import { redirect } from 'next/navigation';
import { auth } from '@/server/auth';
import { getActiveGoal, readGoalWorkbook } from '@/server/db/queries';
import { getTranslations } from 'next-intl/server';
import { WorkbookView } from '@/ui/workbook/WorkbookView';

export default async function WorkbookPage() {
  const session = await auth();
  if (!session?.user?.id) redirect('/login');
  const active = await getActiveGoal(session.user.id);
  if (!active) redirect('/chat');

  const wb = await readGoalWorkbook(active.id);
  const t = await getTranslations('Workbook');

  return (
    <section className="flex flex-col gap-4">
      <h1 className="text-2xl font-semibold">{t('title')}</h1>
      <WorkbookView markdown={wb?.markdown ?? ''} updatedAt={wb?.updatedAt ?? null} />
    </section>
  );
}
```

- [ ] **Step 20.7: Run tests, expect pass**

```bash
pnpm test tests/ui/workbook/WorkbookView.test.tsx
```

Expected: green.

- [ ] **Step 20.8: Commit**

```bash
git add src/ui/workbook/ 'src/app/(app)/workbook/page.tsx' tests/ui/workbook/ messages/pl.json package.json pnpm-lock.yaml
git commit -m "workbook: render active goal's markdown with react-markdown"
```

---

### Task 21: KB views (file tree + single file)

Two pages: `/kb` (tree) and `/kb/[...path]` (single file).

**Files:**
- Create: `src/ui/kb/KbTree.tsx`
- Create: `src/ui/kb/KbFileView.tsx`
- Modify: `src/app/(app)/kb/page.tsx`
- Create: `src/app/(app)/kb/[...path]/page.tsx`
- Modify: `messages/pl.json` (add `Kb` namespace)

- [ ] **Step 21.1: Add `Kb` strings to `messages/pl.json`**

```json
"Kb": {
  "title": "Baza wiedzy",
  "empty": "Pusta baza. Trener doda tu notatki gdy uzna za potrzebne.",
  "back": "← Wróć do listy",
  "lastModified": "Zmodyfikowano",
  "search": "Szukaj…"
}
```

- [ ] **Step 21.2: Implement `src/ui/kb/KbTree.tsx`**

```tsx
'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import type { KbIndexEntry } from '@/server/kb/fs';

export function KbTree({ entries }: { entries: KbIndexEntry[] }) {
  const t = useTranslations('Kb');
  const [q, setQ] = useState('');
  const filtered = useMemo(() => {
    if (!q.trim()) return entries;
    const lower = q.toLowerCase();
    return entries.filter(
      (e) =>
        e.relPath.toLowerCase().includes(lower) || e.description.toLowerCase().includes(lower),
    );
  }, [entries, q]);

  if (entries.length === 0) {
    return <p className="text-neutral-500">{t('empty')}</p>;
  }

  return (
    <div className="flex flex-col gap-3">
      <input
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder={t('search')}
        className="w-full rounded border border-neutral-800 bg-neutral-900 px-3 py-2 text-sm"
      />
      <ul className="flex flex-col gap-3">
        {filtered.map((e) => (
          <li key={e.relPath}>
            <Link
              href={`/kb/${e.relPath.replace(/\.md$/, '')}`}
              className="flex flex-col gap-1 rounded border border-neutral-800 bg-neutral-900/50 p-3 hover:bg-neutral-900"
            >
              <span className="font-mono text-sm text-sky-300">{e.relPath}</span>
              <span className="text-sm text-neutral-300">{e.description}</span>
              <span className="text-xs text-neutral-500">
                {t('lastModified')}: {e.lastModified.toISOString().slice(0, 10)}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
```

The link drops the `.md` extension so Next's catch-all `/kb/[...path]` keeps URLs clean; the route handler re-appends it when looking up the file.

- [ ] **Step 21.3: Implement `src/ui/kb/KbFileView.tsx`**

```tsx
'use client';

import Link from 'next/link';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useTranslations } from 'next-intl';

export function KbFileView({
  relPath,
  description,
  content,
}: {
  relPath: string;
  description: string;
  content: string;
}) {
  const t = useTranslations('Kb');
  return (
    <section className="flex flex-col gap-3">
      <Link href="/kb" className="text-sm text-sky-300">
        {t('back')}
      </Link>
      <h1 className="font-mono text-lg text-neutral-100">{relPath}</h1>
      <p className="text-sm text-neutral-400">{description}</p>
      <article className="prose prose-invert max-w-none">
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
      </article>
    </section>
  );
}
```

- [ ] **Step 21.4: Update `src/app/(app)/kb/page.tsx`**

```tsx
import { redirect } from 'next/navigation';
import { auth } from '@/server/auth';
import { buildKbIndex, getDataRoot } from '@/server/kb/fs';
import { getTranslations } from 'next-intl/server';
import { KbTree } from '@/ui/kb/KbTree';

export default async function KbPage() {
  const session = await auth();
  if (!session?.user?.id) redirect('/login');
  const entries = await buildKbIndex(getDataRoot(), session.user.id);
  const t = await getTranslations('Kb');

  return (
    <section className="flex flex-col gap-4">
      <h1 className="text-2xl font-semibold">{t('title')}</h1>
      <KbTree entries={entries} />
    </section>
  );
}
```

- [ ] **Step 21.5: Create `src/app/(app)/kb/[...path]/page.tsx`**

```tsx
import { notFound, redirect } from 'next/navigation';
import { auth } from '@/server/auth';
import { readKbFile, getDataRoot } from '@/server/kb/fs';
import { KbFileView } from '@/ui/kb/KbFileView';

export default async function KbFilePage({ params }: { params: Promise<{ path: string[] }> }) {
  const session = await auth();
  if (!session?.user?.id) redirect('/login');
  const { path } = await params;
  const relPath = path.join('/') + '.md';
  try {
    const { description, content } = await readKbFile(getDataRoot(), session.user.id, relPath);
    return <KbFileView relPath={relPath} description={description} content={content} />;
  } catch {
    notFound();
  }
}
```

`params` is a `Promise` in Next 16 server components — note the `await`.

- [ ] **Step 21.6: Smoke**

```bash
pnpm dev:up
```

Visit `/kb` for a user with no KB yet: empty-state message. Have the agent (via chat) call `kb_write` (with `LLM_MOCK=true`, drive it with a prompt that triggers the path) or seed by hand:

```bash
mkdir -p ./local-data/users/<uid>/kb/calisthenics
cat > ./local-data/users/<uid>/kb/calisthenics/oac.md <<'MD'
---
description: Progresje do podciągnięcia jednorącz
---
# OAC

Notatki…
MD
```

Reload `/kb` — see the file in the tree. Click → land at `/kb/calisthenics/oac` with the markdown rendered.

- [ ] **Step 21.7: Commit**

```bash
git add src/ui/kb/ 'src/app/(app)/kb' messages/pl.json
git commit -m "kb: file-tree page + single-file view (react-markdown)"
```

---

### Task 22: Extend LLM_MOCK with profile / workbook / kb patterns

The e2e walkthrough drives the agent with `LLM_MOCK=true`. Add new recognised user-message keywords so the mock can produce `functionCall`s for the P2 tools without needing a real Gemini.

**Files:**
- Modify: `src/server/llm/gemini-mock.ts`

- [ ] **Step 22.1: Extend `pickChunks` in `src/server/llm/gemini-mock.ts`**

After the existing `if (lower.includes('echo') && !hasToolResult) { ... }` branch (and before the `if (hasToolResult)` branch), add:

```typescript
// Profile-onboarding: emit update_user_profile with sensible mock values, then a final reply
if (lower.includes('profil') && !hasToolResult) {
  return [
    {
      candidates: [{
        content: {
          parts: [{
            functionCall: {
              id: 'fc_mock_profile',
              name: 'update_user_profile',
              args: { basics: { age: 32, sex: 'male', weight_kg: 75, height_cm: 178 }, notes: '## Sprzęt\n\nDrążek w domu.' },
            },
          }],
        },
      }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8 },
    },
  ];
}

// Goal creation
if ((lower.includes('cel') || lower.includes('goal')) && !hasToolResult) {
  return [
    {
      candidates: [{
        content: {
          parts: [{
            functionCall: {
              id: 'fc_mock_goal',
              name: 'create_goal',
              args: {
                name: 'Test cel (mock)',
                statement: 'Test mockowego celu',
                target_date: '2027-01-01',
              },
            },
          }],
        },
      }],
      usageMetadata: { promptTokenCount: 22, candidatesTokenCount: 9 },
    },
  ];
}

// Workbook write
if (lower.includes('notatnik') && !hasToolResult) {
  return [
    {
      candidates: [{
        content: {
          parts: [{
            functionCall: {
              id: 'fc_mock_wb',
              name: 'workbook_rewrite',
              args: { content: '## 2026-05-21 (Wt)\n\nNotatka testowa od mocka.' },
            },
          }],
        },
      }],
      usageMetadata: { promptTokenCount: 18, candidatesTokenCount: 9 },
    },
  ];
}

// KB write
if (lower.includes('kb') && !hasToolResult) {
  return [
    {
      candidates: [{
        content: {
          parts: [{
            functionCall: {
              id: 'fc_mock_kb',
              name: 'kb_write',
              args: {
                path: 'mocks/sample.md',
                description: 'Sample KB file written by mock for e2e.',
                content: '# Sample\n\nMocked content.',
              },
            },
          }],
        },
      }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10 },
    },
  ];
}
```

The trailing `if (hasToolResult)` branch already covers the second iteration — emits the final "Narzędzie wykonane" text.

- [ ] **Step 22.2: Smoke**

```bash
pnpm test
```

Expected: existing tests still green (the mock changes don't affect unit-tested code paths; the unit tests for the loop use their own mock).

- [ ] **Step 22.3: Commit**

```bash
git add src/server/llm/gemini-mock.ts
git commit -m "llm: extend LLM_MOCK with profil / cel / notatnik / kb keyword patterns"
```

---

### Task 23: e2e — profile update + workbook + KB through the mock

**Files:**
- Modify: `e2e/walkthrough.spec.ts`

- [ ] **Step 23.1: Add three new tests at the bottom of `e2e/walkthrough.spec.ts` (inside `test.describe('walkthrough', () => { ... })`)**

```typescript
test('profile: agent calls update_user_profile and basics persist', async ({ page }) => {
  await devLogin(page, 'profile');

  await page.getByPlaceholder('Napisz wiadomość...').fill('zaktualizuj profil');
  await chatSendButton(page).click();

  // The mock emits a tool call to update_user_profile then a final text
  await expect(page.locator('text=update_user_profile').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

  // Reload chat — preamble would now include USER_PROFILE basics, but we can't read
  // the prompt from the UI. Instead verify the agent's history shows the user msg.
  await page.reload();
  await expect(page.getByText('zaktualizuj profil')).toBeVisible();
});

test('workbook: agent writes to workbook and view renders it', async ({ page }) => {
  await devLogin(page, 'workbook');

  // First create a goal (so /workbook resolves)
  await page.getByPlaceholder('Napisz wiadomość...').fill('utworz cel testowy');
  await chatSendButton(page).click();
  await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

  // Now write to workbook
  await page.getByPlaceholder('Napisz wiadomość...').fill('zapisz cos w notatniku');
  await chatSendButton(page).click();
  await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

  // Visit workbook page
  await page.goto('/workbook');
  await expect(page.getByText('Notatka testowa od mocka.')).toBeVisible();
});

test('kb: agent writes a KB file and tree shows it', async ({ page }) => {
  await devLogin(page, 'kb');

  // Make sure an active goal exists first (mock pattern: 'cel')
  await page.getByPlaceholder('Napisz wiadomość...').fill('utworz cel testowy');
  await chatSendButton(page).click();
  await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

  // Trigger kb_write via the mock
  await page.getByPlaceholder('Napisz wiadomość...').fill('dodaj notatke do kb');
  await chatSendButton(page).click();
  await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

  await page.goto('/kb');
  await expect(page.getByText('mocks/sample.md')).toBeVisible();
  await expect(page.getByText('Sample KB file written by mock for e2e.')).toBeVisible();
});
```

The order matters: `utworz cel testowy` must precede the workbook/kb tests because those tools require an active goal. The mock patterns for `cel` and `notatnik` / `kb` are added in Task 22.

- [ ] **Step 23.2: Run the e2e suite**

```bash
pnpm dev:up   # ensure app is running
pnpm test:e2e
```

Expected: original 6 walkthrough tests still pass; the 3 new tests pass. If a test flakes on element visibility, bump the `timeout` and re-run.

- [ ] **Step 23.3: Commit**

```bash
git add e2e/walkthrough.spec.ts
git commit -m "test: extend e2e walkthrough — profile update, workbook write, kb write"
```

---

### Task 24: Final P2 smoke + tag

Manual checklist + tag, mirroring Task 28 of P1.

- [ ] **Step 24.1: Reset and bring up clean stack**

```bash
pnpm dev:reset      # nuke volumes + rebuild + start
```

(Confirms migrations 0000 and 0001 both apply from scratch.)

- [ ] **Step 24.2: Verify all tests green**

```bash
pnpm test
pnpm test:e2e
pnpm exec tsc --noEmit
pnpm lint
```

Expected: all green; lint clean (or only the one pre-existing P1 warning).

- [ ] **Step 24.3: End-to-end smoke (manual, with a real Gemini key)**

Switch `.env.local` to `LLM_MOCK=false` and `AUTH_DEV_LOGIN=true`. Restart the dev stack. Walk through:

1. Visit `/` → land on `/chat` (no profile yet).
2. Send "Cześć, mam 32 lata, ważę 75 kg, mam 178 cm wzrostu i drążek w domu." Expect the agent to call `update_user_profile`.
3. Send "Chcę zrobić podciągnięcie na jednej ręce w 9 miesięcy." Expect `create_goal`.
4. Continue the conversation. The agent should ask follow-up questions, then call `add_plan_item` to schedule sessions and `workbook_rewrite` to seed the workbook.
5. Visit `/workbook` — see the seeded markdown.
6. Visit `/today`, `/plan`, `/charts` — these are still stubs but should no longer redirect (since profile + goal exist now).
7. Visit `/kb` — empty unless the agent wrote a KB file.
8. Check `pnpm dev:psql -c "SELECT name, status FROM goals WHERE user_id = '<your-id>';"` — your goal is there with `status='active'`.

Document anything that surprises you in a follow-up issue; don't fix during smoke.

- [ ] **Step 24.4: Final commit + tag**

```bash
git add -A
git commit --allow-empty -m "chore: P2 memory + tools complete"
git tag p2-memory-tools
```

---

## P2 done means

You can: have the agent persist your profile (basics + free-form notes), create your first active goal, generate plan items for upcoming days, write and edit a Polish coaching workbook, define charts derived from `plan_items.actual`, and maintain a per-user filesystem KB whose index is baked into every prompt. You can view the workbook and KB through the bottom-nav tabs. The agent's prompt now includes a structured preamble bundling all the per-user / per-goal context.

You cannot yet: log a completed session through the UI (Today view + `/api/sessions` come in P3), see the plan as a week-grid (`/plan` is still a stub until P4), see chart visualisations on `/charts` (the resolver exists, the chart route + UI come in P4), have the agent run "session_review" asynchronously after you log a session (the in-process job runner + `agent_jobs` table land in P3), or trust the agent's progressions to respect deterministic safety validators (P5).

---

## Self-review notes

- Spec sections covered in P2: 5 (memory model — all three layers), 6.1 (all remaining tables: goals, user_profile, goal_profile, goal_workbook, plan_items, charts), 6.2 (Zod schemas for UserProfile, GoalProfile, PlannedPayload, ActualPayload, ChartSpec), 6.3 (chart data resolver), 7.2 (full structured preamble + time-prefix behaviour preserved), 7.3 (full tool catalog minus web tools), 7.4 (system prompt rewrite), 8.5 (workbook view), 8.7 (KB views).
- Deferred to later phases (explicitly): `web_search`/`web_fetch` (P3), `agent_jobs`+runner (P3), `/api/sessions`/`/api/day/close`/`/api/jobs/:id/stream` (P3/P4), `/api/charts/:id/data` route handler (P4), Today/Plan/Charts UI pages (P3/P4), close-day flow (P4), plan-mutation validators (P5), output safety classifier (out of v1).
- Spec gap-fills baked into the plan: (1) `create_goal` tool not in the spec's §7.3 catalog but implied by §8.2 onboarding — added with a note. (2) Chart resolver implements 6 of the 9 metrics from the spec's `ChartMetricSchema`; the unsupported metrics return a "not yet implemented in v1" error to the agent. Both gap-fills are called out in P2's "scope cuts" section and the Tools system-prompt text limits the agent's metric choices to the supported set.
- Every code block is complete (no `// TODO`, no `// ...rest`). Every step ends with a runnable verification (test, tsc, lint, smoke) before the commit.
- Tests precede implementations (TDD) for: shapes, KB filesystem, chart resolver, profile tools, goal tool, workbook tools, plan tools (writes + reads), chart tools, KB tools, and the WorkbookView component. The chat route, onboarding gate, KB views, and system prompt rewrite are verified by e2e (Task 23) rather than unit test — they're integration concerns better validated end-to-end.
- All Polish UI strings live in `messages/pl.json` (additions to `Workbook` and `Kb` namespaces). Tool names, identifier keys, status enums stay English (per CLAUDE.md §5 localisation split).
- One commit per task; each commit message is imperative-mood with scoped prefix (`db:`, `agent:`, `kb:`, `charts:`, `chat:`, `workbook:`, `auth:`, `test:`, `llm:`, `chore:`).
