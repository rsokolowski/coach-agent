# Admin Usage Panel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build an author-only `/admin/usage` panel showing per-user LLM usage with cost breakdowns plus broader usage, sorted by last active, top 50, with expand-in-place drilldowns (user → day → per-LLM-activity).

**Architecture:** Tag every `llm_calls` row with a `source` at write time (new nullable column; threaded through `recordLlmCall`). A server module aggregates a 30-day rolling window into a nested tree via raw SQL + a pure rollup function. A gated admin layout renders the panel; a client accordion handles all expand/collapse with no on-expand network.

**Tech Stack:** Next.js 16 App Router (server + client components), Drizzle ORM + raw `sql` template, Postgres, next-intl (`pl` locale), Vitest + Testing Library, Tailwind v4 / shadcn (Base UI).

## Global Constraints

- TypeScript strict + `noUncheckedIndexedAccess`. Imports use the `@/` alias.
- Server-only code lives under `src/server/` and is never imported into client components except across a route/server-component boundary.
- Polish UI strings live exclusively in `messages/pl.json` (namespace `AdminUsage`); no hardcoded Polish in components. English for code identifiers, enums, source keys.
- Admin gating is `isAdmin(session?.user?.email)` (`src/server/admin.ts`, reads `ADMIN_EMAILS`); fail-closed → `notFound()`.
- DB/LLM-touching routes set `export const runtime = 'nodejs'`.
- Day bucketing uses timezone `Europe/Warsaw` (matches `USER_TZ`).
- Rolling window = 30 days. No pagination, no charts (v0).
- Tests: NO real DB or LLM — mock at module boundary (`@/server/db/client`, `@/server/llm/*`). Commit messages: imperative, scoped prefix (`db:`, `ui:`, `test:`, `chore:`, `docs:`). End commit messages with the `Co-Authored-By` trailer.
- SQL aggregate values come back as **strings** (numeric/bigint) — wrap every numeric column in `Number(...)` when mapping rows.

---

### Task 1: `source` column + `LlmSource` type + threaded `recordLlmCall`

**Files:**
- Modify: `src/server/db/schema.ts` (the `llmCalls` table, ~line 95-111)
- Modify: `src/server/llm/cost.ts` (`recordLlmCall`, ~line 36-61)
- Modify: `src/server/agent/loop.ts:200` (loop record site)
- Modify: `src/server/agent/tools/web-fetch.ts:57`, `src/server/agent/tools/web-search.ts:70`, `src/server/agent/tools/research.ts:60`, `src/server/photos/describe.ts:72`, `src/server/exercises/research.ts:90`, `src/server/notifications/copy.ts:66`
- Create migration: `drizzle/NNNN_*.sql` (generated)
- Test: `tests/server/llm/cost.test.ts` (create if absent; otherwise extend)

**Interfaces:**
- Produces: `export type LlmSource = 'chat' | 'close_day' | 'photo_describe' | 'exercise_research' | 'web_search' | 'web_fetch' | 'research' | 'proactive'` (in `cost.ts`); `recordLlmCall(args: { ...; source: LlmSource })` — `source` is now **required**.
- Consumes (existing): `AgentInput.invocationContext: 'chat' | 'close_day'` (already present, `src/server/agent/types.ts:3`).

- [ ] **Step 1: Write the failing test**

In `tests/server/llm/cost.test.ts` (mock the db client; mirror the existing mock pattern used by other `@/server/db/client` tests):

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const insertValues = vi.fn().mockResolvedValue(undefined);
vi.mock('@/server/db/client', () => ({
  db: { insert: () => ({ values: insertValues }) },
}));

import { recordLlmCall } from '@/server/llm/cost';

describe('recordLlmCall', () => {
  beforeEach(() => insertValues.mockClear());

  it('persists the source tag', async () => {
    await recordLlmCall({
      userId: 'u1', model: 'gemini-3.5-flash',
      inTokens: 100, outTokens: 50, source: 'web_search',
    });
    expect(insertValues).toHaveBeenCalledTimes(1);
    expect(insertValues.mock.calls[0][0]).toMatchObject({ source: 'web_search', userId: 'u1' });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest run tests/server/llm/cost.test.ts`
Expected: FAIL — `source` is not yet accepted / not written (TS error or missing property in asserted object).

- [ ] **Step 3a: Add the schema column**

In `src/server/db/schema.ts`, inside the `llmCalls` table definition (after `costUsd`), add:

```ts
    // Activity attribution for the admin usage panel. NULL = pre-migration legacy row.
    source: text('source'),
```

(No new index — the existing `(user_id, ts)` index covers the panel's window filter; data volume is tiny.)

- [ ] **Step 3b: Thread `source` through `recordLlmCall`**

In `src/server/llm/cost.ts`, add the type and the required param, and write it:

```ts
export type LlmSource =
  | 'chat' | 'close_day' | 'photo_describe' | 'exercise_research'
  | 'web_search' | 'web_fetch' | 'research' | 'proactive';

export async function recordLlmCall(args: {
  userId: string | null;
  model: string;
  inTokens: number;
  outTokens: number;
  cachedInTokens?: number;
  costUsd?: number;
  source: LlmSource;
}): Promise<void> {
  const cachedIn = args.cachedInTokens ?? 0;
  const cost = args.costUsd != null && args.costUsd > 0
    ? args.costUsd
    : estimateCostUsd(args.model, args.inTokens, args.outTokens, cachedIn);
  await db.insert(llmCalls).values({
    userId: args.userId,
    model: args.model,
    inTokens: args.inTokens,
    outTokens: args.outTokens,
    cacheReadTokens: cachedIn,
    cacheCreationTokens: 0,
    costUsd: cost.toFixed(4),
    source: args.source,
  });
}
```

- [ ] **Step 3c: Tag every call site**

Add one property to each existing `recordLlmCall({ ... })` call:
- `src/server/agent/loop.ts:200` → `source: input.invocationContext ?? 'chat',` (maps chat-turn → `'chat'`, close_day job → `'close_day'`)
- `src/server/agent/tools/web-fetch.ts:57` → `source: 'web_fetch',`
- `src/server/agent/tools/web-search.ts:70` → `source: 'web_search',`
- `src/server/agent/tools/research.ts:60` → `source: 'research',`
- `src/server/photos/describe.ts:72` → `source: 'photo_describe',`
- `src/server/exercises/research.ts:90` → `source: 'exercise_research',`
- `src/server/notifications/copy.ts:66` → `source: 'proactive',`

- [ ] **Step 4: Run the test + tsc to verify green**

Run: `pnpm vitest run tests/server/llm/cost.test.ts && pnpm exec tsc --noEmit`
Expected: cost test PASS; tsc clean (every call site now supplies `source`, so the required param compiles).

- [ ] **Step 5: Generate and inspect the migration**

Run: `pnpm db:generate`
Then open the newly created `drizzle/NNNN_*.sql` and confirm it is exactly an additive `ALTER TABLE "llm_calls" ADD COLUMN "source" text;` (nullable, no default, no data loss, no unrelated changes). If it contains anything destructive, stop and report.

- [ ] **Step 6: Run the full host test suite**

Run: `pnpm test`
Expected: all tests pass (existing `recordLlmCall` callers in tests may need `source` added — if any test fails to compile, add the appropriate `source` literal to that test's call).

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "db: tag llm_calls with activity source

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 2: `getAdminUsage()` aggregation module

**Files:**
- Create: `src/server/admin/usage.ts`
- Test: `tests/server/admin/usage.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const WINDOW_DAYS = 30;
  export type ActivityStat = { source: string | null; model: string; costUsd: number; inTokens: number; outTokens: number; cachedTokens: number; calls: number };
  export type DayStat = { date: string; costUsd: number; inTokens: number; outTokens: number; cachedTokens: number; calls: number; activities: ActivityStat[] };
  export type UserUsage = { userId: string; email: string; name: string | null; lastActive: Date | null; costUsd: number; inTokens: number; outTokens: number; cachedTokens: number; calls: number; messages: number; sessions: number; photos: number; goals: number; activeGoalName: string | null; days: DayStat[] };
  export type AdminUsage = { users: UserUsage[]; totalUsers: number; orphanCostUsd: number };
  type UserRow = { userId: string; email: string; name: string | null; lastActive: Date | null; messages: number; sessions: number; photos: number; goals: number; activeGoalName: string | null };
  type LlmRow = { userId: string; day: string; source: string | null; model: string; costUsd: number; inTokens: number; outTokens: number; cachedTokens: number; calls: number };
  export function buildUsageTree(userRows: UserRow[], llmRows: LlmRow[], orphanCostUsd: number, totalUsers: number): AdminUsage;
  export function getAdminUsage(now?: Date): Promise<AdminUsage>;
  ```
- Consumes: `db` and `sql` from `@/server/db/client` (the project exposes `db`; import `sql` from `drizzle-orm`).

- [ ] **Step 1: Write the failing test (pure rollup)**

`tests/server/admin/usage.test.ts` — test `buildUsageTree` directly (pure, no db):

```ts
import { describe, it, expect } from 'vitest';
import { buildUsageTree } from '@/server/admin/usage';

const userRows = [
  { userId: 'u1', email: 'a@x.test', name: 'A', lastActive: new Date('2026-06-22T08:00:00Z'),
    messages: 3, sessions: 1, photos: 2, goals: 1, activeGoalName: 'Cel' },
];
const llmRows = [
  { userId: 'u1', day: '2026-06-22', source: 'chat', model: 'gemini-3.5-flash',
    costUsd: 0.03, inTokens: 100, outTokens: 50, cachedTokens: 10, calls: 2 },
  { userId: 'u1', day: '2026-06-22', source: 'research', model: 'gemini-3.1-pro-preview',
    costUsd: 0.10, inTokens: 200, outTokens: 80, cachedTokens: 0, calls: 1 },
  { userId: 'u1', day: '2026-06-21', source: 'chat', model: 'gemini-3.5-flash',
    costUsd: 0.01, inTokens: 40, outTokens: 20, cachedTokens: 0, calls: 1 },
];

describe('buildUsageTree', () => {
  it('nests llm rows into day + activity levels and rolls up totals', () => {
    const out = buildUsageTree(userRows, llmRows, 0.5, 7);
    expect(out.totalUsers).toBe(7);
    expect(out.orphanCostUsd).toBe(0.5);
    const u = out.users[0]!;
    expect(u.calls).toBe(4);
    expect(u.costUsd).toBeCloseTo(0.14, 6);
    expect(u.days.map((d) => d.date)).toEqual(['2026-06-22', '2026-06-21']); // newest first
    const d0 = u.days[0]!;
    expect(d0.calls).toBe(3);
    expect(d0.costUsd).toBeCloseTo(0.13, 6);
    expect(d0.activities).toHaveLength(2);
    expect(d0.activities.map((a) => a.source).sort()).toEqual(['chat', 'research']);
  });

  it('keeps a user with no llm rows but with non-llm activity', () => {
    const out = buildUsageTree(userRows, [], 0, 1);
    expect(out.users[0]!.days).toEqual([]);
    expect(out.users[0]!.costUsd).toBe(0);
    expect(out.users[0]!.messages).toBe(3);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest run tests/server/admin/usage.test.ts`
Expected: FAIL — `buildUsageTree` not exported / module missing.

- [ ] **Step 3: Implement the module**

`src/server/admin/usage.ts`:

```ts
import { sql } from 'drizzle-orm';
import { db } from '@/server/db/client';

export const WINDOW_DAYS = 30;
const USER_TZ = 'Europe/Warsaw';
const USER_LIMIT = 50;

export type ActivityStat = { source: string | null; model: string; costUsd: number; inTokens: number; outTokens: number; cachedTokens: number; calls: number };
export type DayStat = { date: string; costUsd: number; inTokens: number; outTokens: number; cachedTokens: number; calls: number; activities: ActivityStat[] };
export type UserUsage = { userId: string; email: string; name: string | null; lastActive: Date | null; costUsd: number; inTokens: number; outTokens: number; cachedTokens: number; calls: number; messages: number; sessions: number; photos: number; goals: number; activeGoalName: string | null; days: DayStat[] };
export type AdminUsage = { users: UserUsage[]; totalUsers: number; orphanCostUsd: number };

type UserRow = { userId: string; email: string; name: string | null; lastActive: Date | null; messages: number; sessions: number; photos: number; goals: number; activeGoalName: string | null };
type LlmRow = { userId: string; day: string; source: string | null; model: string; costUsd: number; inTokens: number; outTokens: number; cachedTokens: number; calls: number };

export function buildUsageTree(userRows: UserRow[], llmRows: LlmRow[], orphanCostUsd: number, totalUsers: number): AdminUsage {
  const byUser = new Map<string, LlmRow[]>();
  for (const r of llmRows) {
    const arr = byUser.get(r.userId) ?? [];
    arr.push(r);
    byUser.set(r.userId, arr);
  }

  const users: UserUsage[] = userRows.map((u) => {
    const rows = byUser.get(u.userId) ?? [];
    // group by day (rows already sorted newest-day-first by SQL; preserve via Map insertion order)
    const dayMap = new Map<string, LlmRow[]>();
    for (const r of rows) {
      const arr = dayMap.get(r.day) ?? [];
      arr.push(r);
      dayMap.set(r.day, arr);
    }
    const days: DayStat[] = [...dayMap.entries()].map(([date, drows]) => {
      const activities: ActivityStat[] = drows.map((r) => ({
        source: r.source, model: r.model, costUsd: r.costUsd,
        inTokens: r.inTokens, outTokens: r.outTokens, cachedTokens: r.cachedTokens, calls: r.calls,
      }));
      return {
        date,
        costUsd: sum(activities, (a) => a.costUsd),
        inTokens: sum(activities, (a) => a.inTokens),
        outTokens: sum(activities, (a) => a.outTokens),
        cachedTokens: sum(activities, (a) => a.cachedTokens),
        calls: sum(activities, (a) => a.calls),
        activities,
      };
    });
    return {
      userId: u.userId, email: u.email, name: u.name, lastActive: u.lastActive,
      costUsd: sum(days, (d) => d.costUsd),
      inTokens: sum(days, (d) => d.inTokens),
      outTokens: sum(days, (d) => d.outTokens),
      cachedTokens: sum(days, (d) => d.cachedTokens),
      calls: sum(days, (d) => d.calls),
      messages: u.messages, sessions: u.sessions, photos: u.photos, goals: u.goals,
      activeGoalName: u.activeGoalName, days,
    };
  });

  return { users, totalUsers, orphanCostUsd };
}

function sum<T>(arr: T[], f: (t: T) => number): number {
  return arr.reduce((acc, t) => acc + f(t), 0);
}

export async function getAdminUsage(now: Date = new Date()): Promise<AdminUsage> {
  const cutoff = new Date(now.getTime() - WINDOW_DAYS * 86_400_000);

  const userRowsRaw = await db.execute(sql`
    SELECT u.id AS user_id, u.email, u.name,
      GREATEST(
        (SELECT MAX(cm.created_at) FROM chat_messages cm WHERE cm.user_id = u.id),
        (SELECT MAX(lc.ts)        FROM llm_calls lc    WHERE lc.user_id = u.id),
        (SELECT MAX(g.last_activity_at) FROM goals g   WHERE g.user_id = u.id)
      ) AS last_active,
      (SELECT COUNT(*) FROM chat_messages cm WHERE cm.user_id = u.id AND cm.role = 'user' AND cm.created_at >= ${cutoff}) AS messages,
      (SELECT COUNT(*) FROM plan_items pi JOIN goals g ON g.id = pi.goal_id WHERE g.user_id = u.id AND pi.status = 'done' AND pi.completed_at >= ${cutoff}) AS sessions,
      (SELECT COUNT(*) FROM photos p WHERE p.user_id = u.id AND p.status = 'sent' AND p.created_at >= ${cutoff}) AS photos,
      (SELECT COUNT(*) FROM goals g WHERE g.user_id = u.id) AS goals,
      (SELECT g.name FROM goals g WHERE g.user_id = u.id AND g.status = 'active' LIMIT 1) AS active_goal_name
    FROM "user" u
    ORDER BY last_active DESC NULLS LAST
    LIMIT ${USER_LIMIT}
  `);

  const userRows: UserRow[] = (userRowsRaw.rows as Record<string, unknown>[]).map((r) => ({
    userId: String(r.user_id),
    email: String(r.email),
    name: (r.name as string | null) ?? null,
    lastActive: r.last_active ? new Date(r.last_active as string) : null,
    messages: Number(r.messages),
    sessions: Number(r.sessions),
    photos: Number(r.photos),
    goals: Number(r.goals),
    activeGoalName: (r.active_goal_name as string | null) ?? null,
  }));

  const ids = userRows.map((u) => u.userId);
  let llmRows: LlmRow[] = [];
  if (ids.length > 0) {
    const llmRaw = await db.execute(sql`
      SELECT lc.user_id,
        (lc.ts AT TIME ZONE ${USER_TZ})::date AS day,
        lc.source, lc.model,
        COALESCE(SUM(lc.cost_usd), 0)          AS cost_usd,
        COALESCE(SUM(lc.in_tokens), 0)         AS in_tokens,
        COALESCE(SUM(lc.out_tokens), 0)        AS out_tokens,
        COALESCE(SUM(lc.cache_read_tokens), 0) AS cached_tokens,
        COUNT(*)                               AS calls
      FROM llm_calls lc
      WHERE lc.user_id = ANY(${ids}) AND lc.ts >= ${cutoff}
      GROUP BY lc.user_id, day, lc.source, lc.model
      ORDER BY day DESC
    `);
    llmRows = (llmRaw.rows as Record<string, unknown>[]).map((r) => ({
      userId: String(r.user_id),
      day: typeof r.day === 'string' ? r.day.slice(0, 10) : new Date(r.day as string).toISOString().slice(0, 10),
      source: (r.source as string | null) ?? null,
      model: String(r.model),
      costUsd: Number(r.cost_usd),
      inTokens: Number(r.in_tokens),
      outTokens: Number(r.out_tokens),
      cachedTokens: Number(r.cached_tokens),
      calls: Number(r.calls),
    }));
  }

  const orphanRaw = await db.execute(sql`
    SELECT COALESCE(SUM(cost_usd), 0) AS orphan_cost FROM llm_calls WHERE user_id IS NULL AND ts >= ${cutoff}
  `);
  const orphanCostUsd = Number((orphanRaw.rows[0] as Record<string, unknown>)?.orphan_cost ?? 0);

  const totalRaw = await db.execute(sql`SELECT COUNT(*) AS n FROM "user"`);
  const totalUsers = Number((totalRaw.rows[0] as Record<string, unknown>)?.n ?? 0);

  return buildUsageTree(userRows, llmRows, orphanCostUsd, totalUsers);
}
```

Note: verify `db.execute` returns `{ rows }` in this project (node-postgres driver). If the project's `db.execute` returns the array directly, adjust `.rows` accordingly — check an existing `db.execute`/`sql` usage first (e.g. grep `db.execute` in `src/server`). If none exists, the Drizzle node-pg `db.execute` returns a `pg` `QueryResult` with `.rows`.

- [ ] **Step 4: Run the rollup test to verify it passes**

Run: `pnpm vitest run tests/server/admin/usage.test.ts`
Expected: PASS (the pure `buildUsageTree` tests pass; `getAdminUsage` is not exercised by unit tests — its SQL is verified live against the dev stack in Task 5).

- [ ] **Step 5: tsc**

Run: `pnpm exec tsc --noEmit`
Expected: clean.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "db: add admin usage aggregation module

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 3: Admin layout (gating + nav) + `AdminUsage` i18n + `formatUsd`

**Files:**
- Create: `src/app/admin/layout.tsx`
- Modify: `messages/pl.json` (add `AdminUsage` namespace)
- Modify: `src/lib/format.ts` (add `formatUsd`)
- Test: `tests/lib/format.test.ts` (create if absent; otherwise extend)

**Interfaces:**
- Produces: `export function formatUsd(n: number): string` (e.g. `0.0312` → `"$0.0312"`); the `AdminUsage` message namespace; a gated `/admin` layout.

- [ ] **Step 1: Write the failing test for `formatUsd`**

```ts
import { describe, it, expect } from 'vitest';
import { formatUsd } from '@/lib/format';

describe('formatUsd', () => {
  it('formats to 4 decimals with a $ prefix', () => {
    expect(formatUsd(0.0312)).toBe('$0.0312');
    expect(formatUsd(0)).toBe('$0.0000');
    expect(formatUsd(12.5)).toBe('$12.5000');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest run tests/lib/format.test.ts`
Expected: FAIL — `formatUsd` not exported.

- [ ] **Step 3a: Implement `formatUsd`**

In `src/lib/format.ts`:

```ts
export function formatUsd(n: number): string {
  return `$${n.toFixed(4)}`;
}
```

- [ ] **Step 3b: Add the admin layout**

`src/app/admin/layout.tsx` (server component; gates the whole subtree once + minimal nav):

```tsx
import { notFound } from 'next/navigation';
import Link from 'next/link';
import { getTranslations } from 'next-intl/server';
import { auth } from '@/server/auth';
import { isAdmin } from '@/server/admin';

export const runtime = 'nodejs';

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const session = await auth();
  if (!isAdmin(session?.user?.email)) notFound();
  const t = await getTranslations('AdminUsage');

  return (
    <div className="mx-auto max-w-6xl px-5 py-6">
      <nav className="mb-6 flex gap-4 text-sm">
        <Link href="/admin/access-requests" className="text-muted-foreground hover:underline">
          {t('navAccessRequests')}
        </Link>
        <Link href="/admin/usage" className="text-muted-foreground hover:underline">
          {t('navUsage')}
        </Link>
      </nav>
      {children}
    </div>
  );
}
```

- [ ] **Step 3c: Add the `AdminUsage` namespace to `messages/pl.json`**

Add a top-level `"AdminUsage"` key. Keep all copy Polish:

```json
"AdminUsage": {
  "navAccessRequests": "Prośby o dostęp",
  "navUsage": "Zużycie",
  "title": "Zużycie i koszty",
  "subtitle": "Aktywni użytkownicy z ostatnich 30 dni, posortowani wg ostatniej aktywności.",
  "empty": "Brak danych o zużyciu.",
  "shownOf": "Pokazano {shown} z {total}",
  "orphanCost": "Koszt usuniętych użytkowników: {cost}",
  "colUser": "Użytkownik",
  "colLastActive": "Ostatnia aktywność",
  "colCost": "Koszt (30 dni)",
  "colCalls": "Wywołania",
  "colTokens": "Tokeny (we/wy)",
  "colMessages": "Wiadomości",
  "colSessions": "Sesje",
  "colPhotos": "Zdjęcia",
  "colGoals": "Cele",
  "colActivity": "Aktywność",
  "colModel": "Model",
  "noActivity": "Brak aktywności LLM w oknie 30 dni.",
  "never": "nigdy",
  "sourceChat": "Czat",
  "sourceCloseDay": "Zamknięcie dnia",
  "sourcePhotoDescribe": "Analiza zdjęć",
  "sourceExerciseResearch": "Wyszukiwanie wideo",
  "sourceWebSearch": "Wyszukiwanie w sieci",
  "sourceWebFetch": "Pobieranie stron",
  "sourceResearch": "Pogłębiony research",
  "sourceProactive": "Powiadomienia",
  "sourceLegacy": "Starsze (bez etykiety)"
}
```

- [ ] **Step 4: Run the test + tsc**

Run: `pnpm vitest run tests/lib/format.test.ts && pnpm exec tsc --noEmit`
Expected: PASS + clean. (If a JSON-shape/i18n validation test exists in the repo, run `pnpm test` to confirm pl.json still parses.)

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "ui: add gated admin layout, usage i18n, formatUsd

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 4: `/admin/usage` page + `UsageTable` accordion

**Files:**
- Create: `src/app/admin/usage/page.tsx` (server component)
- Create: `src/ui/admin/UsageTable.tsx` (client component)
- Test: `tests/ui/admin/UsageTable.test.tsx`

**Interfaces:**
- Consumes: `getAdminUsage` + `AdminUsage`/`UserUsage` types (Task 2); `formatUsd` (Task 3); `AdminUsage` i18n namespace (Task 3); `formatUserDateTime` from `@/lib/format`.
- Produces: `export function UsageTable({ data }: { data: AdminUsage })`.

- [ ] **Step 1: Write the failing component test**

`tests/ui/admin/UsageTable.test.tsx` — mirror the existing translated-client-component test pattern (wrap in `NextIntlClientProvider` with the `AdminUsage` messages; import them from `messages/pl.json`). Drive the three disclosure levels:

```tsx
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { UsageTable } from '@/ui/admin/UsageTable';
import type { AdminUsage } from '@/server/admin/usage';

const data: AdminUsage = {
  totalUsers: 1, orphanCostUsd: 0,
  users: [{
    userId: 'u1', email: 'a@x.test', name: 'A', lastActive: new Date('2026-06-22T08:00:00Z'),
    costUsd: 0.14, inTokens: 300, outTokens: 130, cachedTokens: 10, calls: 4,
    messages: 3, sessions: 1, photos: 2, goals: 1, activeGoalName: 'Cel',
    days: [{ date: '2026-06-22', costUsd: 0.13, inTokens: 300, outTokens: 130, cachedTokens: 10, calls: 3,
      activities: [{ source: 'chat', model: 'gemini-3.5-flash', costUsd: 0.03, inTokens: 100, outTokens: 50, cachedTokens: 10, calls: 2 }] }],
  }],
};

function renderTable() {
  return render(
    <NextIntlClientProvider locale="pl" messages={messages}>
      <UsageTable data={data} />
    </NextIntlClientProvider>,
  );
}

describe('UsageTable', () => {
  it('shows users, expands to days, expands to activities', () => {
    renderTable();
    expect(screen.getByText('a@x.test')).toBeInTheDocument();
    // days hidden initially
    expect(screen.queryByText('2026-06-22')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /a@x.test/ }));
    const day = screen.getByRole('button', { name: /2026-06-22/ });
    expect(day).toBeInTheDocument();
    fireEvent.click(day);
    expect(screen.getByText(messages.AdminUsage.sourceChat)).toBeInTheDocument();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm vitest run tests/ui/admin/UsageTable.test.tsx`
Expected: FAIL — `UsageTable` module missing.

- [ ] **Step 3a: Implement `UsageTable`**

`src/ui/admin/UsageTable.tsx` (`'use client'`). A three-level disclosure built from plain `<button aria-expanded>` toggles and `useState` sets. Source label lookup keyed by the `LlmSource` strings, NULL → `sourceLegacy`:

```tsx
'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import type { AdminUsage, UserUsage, DayStat } from '@/server/admin/usage';
import { formatUsd, formatUserDateTime } from '@/lib/format';

const SOURCE_KEY: Record<string, string> = {
  chat: 'sourceChat', close_day: 'sourceCloseDay', photo_describe: 'sourcePhotoDescribe',
  exercise_research: 'sourceExerciseResearch', web_search: 'sourceWebSearch', web_fetch: 'sourceWebFetch',
  research: 'sourceResearch', proactive: 'sourceProactive',
};

export function UsageTable({ data }: { data: AdminUsage }) {
  const t = useTranslations('AdminUsage');
  if (data.users.length === 0) return <p className="text-sm text-muted-foreground">{t('empty')}</p>;

  return (
    <div>
      <h1 className="text-2xl font-semibold">{t('title')}</h1>
      <p className="mt-1 text-sm text-muted-foreground">{t('subtitle')}</p>
      <ul className="mt-6 flex flex-col gap-2">
        {data.users.map((u) => <UserRow key={u.userId} u={u} t={t} />)}
      </ul>
      <div className="mt-6 space-y-1 text-xs text-muted-foreground">
        {data.totalUsers > data.users.length
          ? <p>{t('shownOf', { shown: data.users.length, total: data.totalUsers })}</p> : null}
        {data.orphanCostUsd > 0 ? <p>{t('orphanCost', { cost: formatUsd(data.orphanCostUsd) })}</p> : null}
      </div>
    </div>
  );
}

function UserRow({ u, t }: { u: UserUsage; t: ReturnType<typeof useTranslations> }) {
  const [open, setOpen] = useState(false);
  const tokens = `${u.inTokens.toLocaleString('pl-PL')} / ${u.outTokens.toLocaleString('pl-PL')}`;
  return (
    <li className="rounded-xl border border-border bg-card">
      <button
        type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}
        className="flex w-full flex-wrap items-center justify-between gap-3 p-4 text-left"
      >
        <span className="min-w-0">
          <span className="font-medium break-all">{u.email}</span>
          {u.name ? <span className="ml-2 text-sm text-muted-foreground">{u.name}</span> : null}
          <span className="block text-xs text-muted-foreground">
            {t('colLastActive')}: {u.lastActive ? formatUserDateTime(u.lastActive) : t('never')}
            {u.activeGoalName ? ` · ${u.activeGoalName}` : ''}
          </span>
        </span>
        <span className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
          <span className="font-semibold">{formatUsd(u.costUsd)}</span>
          <span className="text-muted-foreground">{t('colCalls')}: {u.calls}</span>
          <span className="text-muted-foreground">{t('colTokens')}: {tokens}</span>
          <span className="text-muted-foreground">{t('colMessages')}: {u.messages}</span>
          <span className="text-muted-foreground">{t('colSessions')}: {u.sessions}</span>
          <span className="text-muted-foreground">{t('colPhotos')}: {u.photos}</span>
          <span className="text-muted-foreground">{t('colGoals')}: {u.goals}</span>
        </span>
      </button>
      {open ? (
        u.days.length === 0
          ? <p className="px-4 pb-4 text-sm text-muted-foreground">{t('noActivity')}</p>
          : <ul className="border-t border-border">{u.days.map((d) => <DayRow key={d.date} d={d} t={t} />)}</ul>
      ) : null}
    </li>
  );
}

function DayRow({ d, t }: { d: DayStat; t: ReturnType<typeof useTranslations> }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="border-b border-border last:border-b-0">
      <button
        type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-sm"
      >
        <span className="font-medium">{d.date}</span>
        <span className="flex gap-4 text-muted-foreground">
          <span>{formatUsd(d.costUsd)}</span>
          <span>{t('colCalls')}: {d.calls}</span>
          <span>{d.inTokens.toLocaleString('pl-PL')} / {d.outTokens.toLocaleString('pl-PL')}</span>
        </span>
      </button>
      {open ? (
        <table className="w-full border-t border-border text-xs">
          <thead className="text-muted-foreground">
            <tr>
              <th className="px-4 py-2 text-left">{t('colActivity')}</th>
              <th className="px-4 py-2 text-left">{t('colModel')}</th>
              <th className="px-4 py-2 text-right">{t('colCost')}</th>
              <th className="px-4 py-2 text-right">{t('colCalls')}</th>
              <th className="px-4 py-2 text-right">{t('colTokens')}</th>
            </tr>
          </thead>
          <tbody>
            {d.activities.map((a, i) => (
              <tr key={`${a.source ?? 'legacy'}-${a.model}-${i}`} className="border-t border-border/50">
                <td className="px-4 py-2">{t(a.source ? (SOURCE_KEY[a.source] ?? 'sourceLegacy') : 'sourceLegacy')}</td>
                <td className="px-4 py-2">{a.model}</td>
                <td className="px-4 py-2 text-right">{formatUsd(a.costUsd)}</td>
                <td className="px-4 py-2 text-right">{a.calls}</td>
                <td className="px-4 py-2 text-right">
                  {a.inTokens.toLocaleString('pl-PL')} / {a.outTokens.toLocaleString('pl-PL')}
                  {a.cachedTokens > 0 ? ` (cache ${a.cachedTokens.toLocaleString('pl-PL')})` : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </li>
  );
}
```

- [ ] **Step 3b: Implement the page**

`src/app/admin/usage/page.tsx`:

```tsx
import { getAdminUsage } from '@/server/admin/usage';
import { UsageTable } from '@/ui/admin/UsageTable';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export default async function AdminUsagePage() {
  const data = await getAdminUsage();
  return <UsageTable data={data} />;
}
```

(Gating is handled by `src/app/admin/layout.tsx` from Task 3.)

- [ ] **Step 4: Run the component test to verify it passes**

Run: `pnpm vitest run tests/ui/admin/UsageTable.test.tsx`
Expected: PASS.

- [ ] **Step 5: tsc + full suite**

Run: `pnpm exec tsc --noEmit && pnpm test`
Expected: clean + all pass.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "ui: admin usage panel page + drilldown table

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

### Task 5: e2e gating + live SQL verification + roadmap update

**Files:**
- Create: `e2e/admin-usage.spec.ts`
- Modify: `docs/superpowers/plans/00-roadmap.md` (mark `/internal/costs` superseded by `/admin/usage`)

**Interfaces:**
- Consumes: `devLogin(page, label)` helper; `ADMIN_EMAILS` env (the e2e orchestrator must expose it — see step 1).

- [ ] **Step 1: Write the e2e spec**

`e2e/admin-usage.spec.ts`. A non-admin dev-login user hitting `/admin/usage` gets a 404 (Next `notFound()`); confirm gating. For the admin-visible case, the e2e stack must set `ADMIN_EMAILS` to the dev-login email pattern — check `scripts/e2e.ts`; if `ADMIN_EMAILS` is not plumbed through, assert ONLY the non-admin 404 path in this spec and note the positive case is covered by the component test. Example (non-admin path):

```ts
import { test, expect } from '@playwright/test';
import { devLogin } from './helpers';

test('non-admin cannot see the usage panel', async ({ page }) => {
  await devLogin(page, 'usage-noadmin');
  const res = await page.goto('/admin/usage');
  expect(res?.status()).toBe(404);
});
```

(Use the repo's actual e2e helper import path — match an existing spec in `e2e/`.)

- [ ] **Step 2: Run e2e**

Run: `pnpm test:e2e -- admin-usage`
Expected: PASS. (First run may cold-compile; rerun once if it flakes on timing, per CLAUDE.md.)

- [ ] **Step 3: Live SQL sanity (manual, against dev stack)**

Bring up the dev stack (`pnpm dev:up`), confirm the migration applied (app boot runs migrate), log in as an `ADMIN_EMAILS` address, open `/admin/usage`, and confirm: users render sorted by last active, expanding a user shows days, expanding a day shows activities with non-empty source labels for any post-migration calls. This is the only check of the raw SQL in `getAdminUsage` (unit tests cover the rollup only). Report what you observed.

- [ ] **Step 4: Update the roadmap**

In `docs/superpowers/plans/00-roadmap.md`, find the P5 entry / deferral table referencing the `/internal/costs` dashboard and note it is superseded by `/admin/usage` (link the spec `docs/superpowers/specs/2026-06-22-admin-usage-panel-design.md`).

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "test: e2e admin usage gating; docs: roadmap supersede internal/costs

Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>"
```

---

## Post-implementation

- Run `/code-review` (medium effort) on the full diff; address critical/major findings; re-run until clean.
- Re-run `pnpm exec tsc --noEmit`, `pnpm test`, `pnpm test:e2e` and confirm green before any deploy.
- This branch is `worktree-admin-usage-panel`; finish via the finishing-a-development-branch skill (PR or merge per user choice). Deploy (if requested) uses the `deploy-prod` skill and requires `ADMIN_EMAILS` to be set in the prod host `.env`.
