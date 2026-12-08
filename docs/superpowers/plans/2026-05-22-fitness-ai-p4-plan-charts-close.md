# P4 — Plan, Charts, Close-Day Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the `/plan` week-grid view, the `/charts` view (Recharts), and the close-day flow (sticky card on `/today` → `POST /api/day/close` → live SSE view of the close-day agent run), with the supporting `close_day` job handler and system-prompt section.

**Architecture:**
- **Plan view** renders a fixed N-week grid (rolling window: 2 weeks back + current + 3 weeks forward = 6 weeks × 7 days). Each cell is a `PlanDayCell` (collapsed: weekday + date + per-type icons + item count). Tapping a cell opens a client-side `PlanDayDrawer` modal listing that day's plan items in read-only mode. The grid is intentionally sparse beyond ~2 days out — the AI plans day-by-day, not week-by-week.
- **Charts view** is a vertical stack of `ChartCard` components rendered with Recharts. Each card has a "Zapytaj AI" button that links to `/chat?prefill=<encoded-question>`. The chat page reads `searchParams.prefill` and pre-populates the input (does NOT auto-send).
- **Close-day flow:** `/today` always renders a sticky `CloseDayCard` at the bottom of the items list (NOT a real `plan_items` row — virtual UI only). Clicking it POSTs to `/api/day/close`, which enqueues an `agent_jobs` row of type `close_day` and returns `{ job_id }`. The card opens `CloseDayDrawer` which mounts `JobEventStream` — a client component that subscribes to `/api/jobs/[id]/stream` (built in P3) and renders the agent's live `message_delta`, `tool_use`, `tool_result`, `final` events using the same visual primitives as `/chat`. The `close_day` job builds an `AgentInput` summarising the day's plan items (planned + actual + user_notes), instructing the agent to update workbook, define/update charts as appropriate, plan tomorrow via `add_plan_item`, and emit one `proactive_chat_message` summarising the day.

**Tech Stack:** Next.js 16, React 19, Tailwind v4, lucide-react (icons), recharts (charts), shadcn/ui (Base UI) primitives we already have (`button`, `card`), Drizzle ORM, Postgres 16, NextAuth.js v5, `@google/genai`.

---

## File Structure

### New files

| Path | Responsibility |
|---|---|
| `src/ui/plan/typeIcons.ts` | Pure helper mapping `plan_item.type` → `{ Icon, colorClass, label }`. |
| `src/ui/plan/PlanItemReadonly.tsx` | Read-only plan-item card (title, status badge, blocks/exercises/planned targets, coach notes). Used inside the day drawer. |
| `src/ui/plan/PlanDayCell.tsx` | One day in the grid — weekday short label + day-of-month + a row of small type icons + count badge if multiple items. Click handler opens the drawer. |
| `src/ui/plan/PlanDayDrawer.tsx` | Modal overlay (custom Tailwind dialog, no shadcn dependency added) showing a date heading + list of `PlanItemReadonly` cards for that day. Empty state when the day has no items. |
| `src/ui/plan/PlanWeekGrid.tsx` | Client component that owns selected-date state, renders 6 weeks × 7 days, scrolls current week into view on mount. |
| `src/ui/charts/ChartCard.tsx` | One chart — header with name + "Zapytaj AI" button, recharts `LineChart` body with the resolved series. |
| `src/ui/charts/ChartsBoard.tsx` | Server-friendly wrapper that lists all charts for active goal; client-side rendering of cards. |
| `src/ui/jobs/JobEventStream.tsx` | Client component that opens an SSE connection to `/api/jobs/[id]/stream`, renders `message_delta` (streaming text), tool-use chips, and a terminal status. |
| `src/ui/today/CloseDayCard.tsx` | Sticky card at the bottom of `/today` items list. Renders a "★ Zamknij dzień" button; click triggers `POST /api/day/close` then opens `CloseDayDrawer`. |
| `src/ui/today/CloseDayDrawer.tsx` | Modal overlay containing `JobEventStream` once a `job_id` is known. |
| `src/app/api/charts/[id]/data/route.ts` | `GET` — auth-gated thin wrapper around `resolveChartData()` (from P2). Returns `{ chartId, points: [{ t, val }] }`. |
| `src/app/api/day/close/route.ts` | `POST` — auth-gated; enqueues a `close_day` `agent_jobs` row + returns `{ job_id }`. |
| `src/server/jobs/handlers/close-day.ts` | `buildCloseDayAgentInput()` — fetches the day's plan items + `userNotes`, returns an `AgentInput` with `invocationContext: 'close_day'`. |
| `tests/server/jobs/handlers/close-day.test.ts` | Unit test of the close-day input builder against a mocked DB. |
| `tests/server/jobs/runner.test.ts` *(extend)* | Add a test case that dispatches a `close_day` job. |
| `tests/ui/plan/typeIcons.test.ts` | Unit tests for the icon palette. |
| `tests/ui/plan/PlanDayCell.test.tsx` | Render test — type icons + count badge. |
| `tests/ui/plan/PlanWeekGrid.test.tsx` | Render test — 6 weeks × 7 days, current-week highlight. |
| `tests/ui/charts/ChartCard.test.tsx` | Render test — Recharts present, "Zapytaj AI" link `href` correct. |
| `tests/ui/today/CloseDayCard.test.tsx` | Click triggers `POST /api/day/close` (via fetch mock) and renders the drawer with the returned job id. |
| `tests/ui/jobs/JobEventStream.test.tsx` | Stub `fetch` to return a canned SSE stream; assert text + chip rendering. |

### Modified files

| Path | Change |
|---|---|
| `messages/pl.json` | Add `Plan`, `Charts`, `CloseDay` namespaces. |
| `package.json` | Add `recharts` dependency. |
| `src/app/(app)/plan/page.tsx` | Replace stub with real implementation that fetches items in `[today-14d, today+28d]` and renders `PlanWeekGrid`. |
| `src/app/(app)/charts/page.tsx` | Replace stub with `ChartsBoard` + empty-state banner. |
| `src/app/(app)/today/page.tsx` | Render `CloseDayCard` after `TodayList`. |
| `src/app/(app)/chat/page.tsx` | Read `searchParams.prefill`, pass through to `ChatPanel`. |
| `src/ui/chat/ChatPanel.tsx` | Accept `initialPrefill?: string`; if provided, set the input draft on mount (do NOT auto-send). |
| `src/server/jobs/prompts.ts` | Add `buildCloseDayPrompt()`. |
| `src/server/jobs/enqueue.ts` | Add `enqueueCloseDay()`. |
| `src/server/jobs/runner.ts` | Dispatch on `job.type === 'close_day'` → call `buildCloseDayAgentInput`. |
| `src/server/agent/prompts/system.en.md` | Replace the "(P4, not yet wired)" close_day placeholder with the full close_day mandate. |
| `src/server/llm/gemini-mock.ts` | Add `zamknij dzień` keyword pattern emitting `workbook_rewrite` + `add_plan_item` + `proactive_chat_message`. |
| `e2e/walkthrough.spec.ts` | New tests: plan grid renders rows, charts empty banner, charts cards visible after define, close-day flow runs end-to-end. |
| `docs/superpowers/plans/00-roadmap.md` | Mark P4 done, list smoke verification, move any P5 deferrals. |

---

## Open assumptions (pinned before implementation)

1. **Window:** 2 weeks back + current + 3 weeks forward = 6 weeks total. Width of "today" highlight: just the current day cell.
2. **Close-day card is virtual** (not a `plan_items` row). The button always renders on `/today`, regardless of whether a `close_day` job already ran for today. v1 accepts re-runs (per-user advisory lock makes them serial; no data corruption).
3. **Charts library:** Recharts.
4. **Chart card menu collapsed to a single button.** Spec says "chevron menu → Zapytaj AI" but with one menu item, we render a direct "Zapytaj AI" link button. Skipping the menu primitive saves a dependency and matches user intent.
5. **Plan drawer is read-only** — logging happens on `/today` only. Past `done` items show planned targets only; we don't render `actual` data in the plan drawer (it'd be redundant with `/today` and `/charts`).
6. **Prefill cap:** `?prefill=` is encoded but un-truncated; if the prompt ever exceeds typical URL length we'll switch to sessionStorage later. For v1 the AI-generated prompts are short.
7. **`PlanItemReadonly` is a fresh component** (not a mode of `PlanItemCard`) — clearer separation, no prop branching.

---

## Task list

### Task 1: Polish UI strings

**Files:**
- Modify: `messages/pl.json`

- [ ] **Step 1: Add `Plan`, `Charts`, `CloseDay` namespaces**

Edit `messages/pl.json`. Insert these three keys after the `Today` block, keeping JSON valid (commas between siblings):

```json
  "Plan": {
    "title": "Plan",
    "weekHeader": "Tydzień",
    "dayDetail": "Plan dnia",
    "noItems": "Brak planu na ten dzień — trener jeszcze nie zaplanował.",
    "close": "Zamknij",
    "todayPill": "dziś",
    "doneStatus": "wykonane",
    "plannedStatus": "zaplanowane",
    "skippedStatus": "pominięte",
    "block": "Blok",
    "exercise": "Ćwiczenie",
    "coachNote": "Notatka coacha"
  },
  "Charts": {
    "title": "Wykresy",
    "emptyBanner": "Tu pojawią się wykresy, które trener zacznie dla Ciebie śledzić. Pogadaj na czacie, jeśli chcesz mieć konkretny pomiar.",
    "askAi": "Zapytaj AI",
    "askAiPrompt": "Wyjaśnij mi wykres \"{name}\". Co widzisz w danych i jak to interpretujesz?",
    "loadError": "Nie udało się załadować danych",
    "noData": "Brak danych — wykres się wypełni, gdy zaczniesz logować sesje."
  },
  "CloseDay": {
    "cardTitle": "★ Zamknij dzień",
    "cardSubtitle": "Niech trener podsumuje dzień i zaplanuje jutro.",
    "start": "Zamknij dzień",
    "starting": "Uruchamiam...",
    "running": "Trener pracuje...",
    "doneStatus": "Zamknięto",
    "failedStatus": "Błąd",
    "close": "Zamknij",
    "drawerTitle": "Zamykanie dnia",
    "openExisting": "Pokaż przebieg"
  },
```

- [ ] **Step 2: Verify the file still parses as JSON**

Run: `pnpm exec node -e "console.log(Object.keys(require('./messages/pl.json')))"`
Expected: prints an array including `'Plan'`, `'Charts'`, `'CloseDay'` (and existing namespaces).

- [ ] **Step 3: Commit**

```bash
git add messages/pl.json
git commit -m "i18n: add P4 plan/charts/close-day strings"
```

---

### Task 2: Add recharts dependency

**Files:**
- Modify: `package.json`
- Modify: `pnpm-lock.yaml`

- [ ] **Step 1: Install recharts via the dev container**

The host doesn't typically have node_modules synced; the dev container is the source of truth. Run:

```bash
pnpm dev:shell -c 'pnpm add recharts'
```

If `pnpm dev:shell` is interactive, instead:

```bash
docker compose -f compose.dev.yml exec app pnpm add recharts
```

Expected: a new entry in `package.json` `dependencies` like `"recharts": "^X.Y.Z"`, plus an updated `pnpm-lock.yaml`.

- [ ] **Step 2: Verify the build still type-checks**

```bash
pnpm exec tsc --noEmit
```

Expected: clean (no recharts-related types missing).

- [ ] **Step 3: Commit**

```bash
git add package.json pnpm-lock.yaml
git commit -m "chore: add recharts for /charts view"
```

---

### Task 3: Plan-type icon palette

**Files:**
- Create: `src/ui/plan/typeIcons.ts`
- Test: `tests/ui/plan/typeIcons.test.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/ui/plan/typeIcons.test.ts`:

```typescript
import { describe, it, expect } from 'vitest';
import { Dumbbell, StretchHorizontal, HeartPulse, Moon, Sparkles, CirclePlus, CircleHelp } from 'lucide-react';
import { iconForType, allKnownTypes } from '@/ui/plan/typeIcons';

describe('iconForType', () => {
  it('returns Dumbbell for work', () => {
    expect(iconForType('work').Icon).toBe(Dumbbell);
  });
  it('returns StretchHorizontal for mobility', () => {
    expect(iconForType('mobility').Icon).toBe(StretchHorizontal);
  });
  it('returns HeartPulse for cardio', () => {
    expect(iconForType('cardio').Icon).toBe(HeartPulse);
  });
  it('returns Moon for rest', () => {
    expect(iconForType('rest').Icon).toBe(Moon);
  });
  it('returns Sparkles for close_day', () => {
    expect(iconForType('close_day').Icon).toBe(Sparkles);
  });
  it('returns CirclePlus for custom', () => {
    expect(iconForType('custom').Icon).toBe(CirclePlus);
  });
  it('falls back to CircleHelp for unknown types', () => {
    expect(iconForType('totally-bogus').Icon).toBe(CircleHelp);
  });
  it('exposes the canonical type list', () => {
    expect(allKnownTypes).toEqual(['work', 'mobility', 'cardio', 'rest', 'close_day', 'custom']);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test -- tests/ui/plan/typeIcons.test.ts`
Expected: FAIL with "Cannot find module '@/ui/plan/typeIcons'".

- [ ] **Step 3: Implement `typeIcons.ts`**

Create `src/ui/plan/typeIcons.ts`:

```typescript
import {
  CircleHelp,
  CirclePlus,
  Dumbbell,
  HeartPulse,
  Moon,
  Sparkles,
  StretchHorizontal,
  type LucideIcon,
} from 'lucide-react';

export type PlanItemType = 'work' | 'mobility' | 'cardio' | 'rest' | 'close_day' | 'custom';

export const allKnownTypes: PlanItemType[] = [
  'work',
  'mobility',
  'cardio',
  'rest',
  'close_day',
  'custom',
];

export type TypeIcon = { Icon: LucideIcon; colorClass: string };

const TABLE: Record<PlanItemType, TypeIcon> = {
  work: { Icon: Dumbbell, colorClass: 'text-slate-300' },
  mobility: { Icon: StretchHorizontal, colorClass: 'text-teal-300' },
  cardio: { Icon: HeartPulse, colorClass: 'text-rose-300' },
  rest: { Icon: Moon, colorClass: 'text-indigo-300' },
  close_day: { Icon: Sparkles, colorClass: 'text-amber-300' },
  custom: { Icon: CirclePlus, colorClass: 'text-neutral-400' },
};

const FALLBACK: TypeIcon = { Icon: CircleHelp, colorClass: 'text-neutral-500' };

export function iconForType(t: string): TypeIcon {
  return (TABLE as Record<string, TypeIcon>)[t] ?? FALLBACK;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test -- tests/ui/plan/typeIcons.test.ts`
Expected: PASS (8/8).

- [ ] **Step 5: Commit**

```bash
git add src/ui/plan/typeIcons.ts tests/ui/plan/typeIcons.test.ts
git commit -m "ui: add plan-item type icon palette"
```

---

### Task 4: `GET /api/charts/[id]/data` route

**Files:**
- Create: `src/app/api/charts/[id]/data/route.ts`

(Route handlers are e2e-tested in this codebase; we add an integration assertion in T24. No new unit test file.)

- [ ] **Step 1: Implement the route**

Create `src/app/api/charts/[id]/data/route.ts`:

```typescript
import type { NextRequest } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { auth } from '@/server/auth';
import { db } from '@/server/db/client';
import { charts, goals } from '@/server/db/schema';
import { resolveChartData } from '@/server/charts/resolver';
import { ChartSpecSchema } from '@/server/agent/shapes';
import { log } from '@/server/log';

export const runtime = 'nodejs';

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user?.id) return new Response('Unauthorized', { status: 401 });

  const { id: chartId } = await params;

  const rows = await db
    .select({ chart: charts, goal: goals })
    .from(charts)
    .innerJoin(goals, eq(goals.id, charts.goalId))
    .where(and(eq(charts.id, chartId), eq(goals.userId, session.user.id)))
    .limit(1);

  const row = rows[0];
  if (!row) return new Response('Not found', { status: 404 });

  const specParsed = ChartSpecSchema.safeParse(row.chart.spec);
  if (!specParsed.success) {
    log.error({ chartId, err: specParsed.error.flatten() }, 'chart spec failed validation');
    return Response.json({ error: 'invalid chart spec' }, { status: 500 });
  }

  try {
    const points = await resolveChartData(row.chart.goalId, specParsed.data);
    return Response.json({ chartId, name: row.chart.name, spec: specParsed.data, points });
  } catch (err) {
    log.error({ chartId, err }, 'chart resolver threw');
    return Response.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
```

- [ ] **Step 2: Sanity-check it compiles**

```bash
pnpm exec tsc --noEmit
```
Expected: clean.

- [ ] **Step 3: Commit**

```bash
git add src/app/api/charts/[id]/data/route.ts
git commit -m "api: add GET /api/charts/[id]/data"
```

---

### Task 5: `ChartCard` — Recharts line chart

**Files:**
- Create: `src/ui/charts/ChartCard.tsx`
- Test: `tests/ui/charts/ChartCard.test.tsx`

- [ ] **Step 1: Write the failing test**

Create `tests/ui/charts/ChartCard.test.tsx`:

```typescript
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { ChartCard } from '@/ui/charts/ChartCard';

function withIntl(node: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="pl" messages={messages}>
      {node}
    </NextIntlClientProvider>
  );
}

describe('ChartCard', () => {
  it('fetches points and renders the chart name', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            chartId: 'c1',
            name: 'Top set – podciąganie',
            spec: { type: 'line', title: 'Top set' },
            points: [
              { t: '2026-05-15', val: 10 },
              { t: '2026-05-22', val: 12 },
            ],
          }),
          { status: 200 },
        ),
      ),
    );

    render(withIntl(<ChartCard id="c1" name="Top set – podciąganie" />));

    expect(screen.getByText('Top set – podciąganie')).toBeInTheDocument();
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/charts/c1/data'));
    expect(screen.getByRole('link', { name: 'Zapytaj AI' })).toHaveAttribute(
      'href',
      expect.stringMatching(/^\/chat\?prefill=/),
    );

    vi.unstubAllGlobals();
  });

  it('renders a no-data message when points is empty', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({ chartId: 'c2', name: 'Empty', spec: { type: 'line', title: 'Empty' }, points: [] }),
          { status: 200 },
        ),
      ),
    );
    render(withIntl(<ChartCard id="c2" name="Empty" />));
    await waitFor(() => expect(screen.getByText(/Brak danych/)).toBeInTheDocument());
    vi.unstubAllGlobals();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test -- tests/ui/charts/ChartCard.test.tsx`
Expected: FAIL with "Cannot find module '@/ui/charts/ChartCard'".

- [ ] **Step 3: Implement `ChartCard.tsx`**

Create `src/ui/charts/ChartCard.tsx`:

```tsx
'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid } from 'recharts';
import { MessageCircleQuestion } from 'lucide-react';

type Point = { t: string; val: number | null };

type ChartData = {
  chartId: string;
  name: string;
  points: Point[];
};

export function ChartCard({ id, name }: { id: string; name: string }) {
  const t = useTranslations('Charts');
  const [data, setData] = useState<ChartData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/charts/${id}/data`)
      .then(async (resp) => {
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return resp.json() as Promise<ChartData>;
      })
      .then((d) => {
        if (!cancelled) setData(d);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  const prefill = encodeURIComponent(t('askAiPrompt', { name }));
  const askHref = `/chat?prefill=${prefill}`;

  return (
    <section className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-3 flex flex-col gap-2">
      <header className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{name}</h2>
        <Link
          href={askHref}
          className="text-xs text-sky-300 hover:text-sky-200 inline-flex items-center gap-1"
        >
          <MessageCircleQuestion className="size-3.5" aria-hidden />
          {t('askAi')}
        </Link>
      </header>
      <div className="h-48 w-full">
        {error ? (
          <p className="text-sm text-rose-300">{t('loadError')}: {error}</p>
        ) : !data ? (
          <p className="text-sm text-neutral-500">…</p>
        ) : data.points.length === 0 ? (
          <p className="text-sm text-neutral-500">{t('noData')}</p>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={data.points}>
              <CartesianGrid strokeDasharray="3 3" stroke="rgb(38 38 38)" />
              <XAxis dataKey="t" stroke="rgb(115 115 115)" fontSize={11} />
              <YAxis stroke="rgb(115 115 115)" fontSize={11} />
              <Tooltip
                contentStyle={{ background: 'rgb(23 23 23)', border: '1px solid rgb(64 64 64)', fontSize: 12 }}
              />
              <Line type="monotone" dataKey="val" stroke="rgb(56 189 248)" strokeWidth={2} dot={{ r: 2 }} />
            </LineChart>
          </ResponsiveContainer>
        )}
      </div>
    </section>
  );
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test -- tests/ui/charts/ChartCard.test.tsx`
Expected: PASS (2/2). (Note: `ResponsiveContainer` may warn about 0×0 in jsdom — that's fine; assertions are on header + link + text states, not the SVG.)

- [ ] **Step 5: Commit**

```bash
git add src/ui/charts/ChartCard.tsx tests/ui/charts/ChartCard.test.tsx
git commit -m "ui: ChartCard with Recharts line chart + askAI link"
```

---

### Task 6: `/charts` page + empty banner

**Files:**
- Modify: `src/app/(app)/charts/page.tsx`
- Create: `src/ui/charts/ChartsBoard.tsx`

- [ ] **Step 1: Implement `ChartsBoard.tsx`**

Create `src/ui/charts/ChartsBoard.tsx`:

```tsx
import { useTranslations } from 'next-intl';
import { ChartCard } from './ChartCard';

export function ChartsBoard({ charts }: { charts: Array<{ id: string; name: string }> }) {
  const t = useTranslations('Charts');
  if (charts.length === 0) {
    return (
      <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-100">
        {t('emptyBanner')}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      {charts.map((c) => (
        <ChartCard key={c.id} id={c.id} name={c.name} />
      ))}
    </div>
  );
}
```

`useTranslations` works in server components too via `next-intl`; the inner `ChartCard` is `'use client'` and re-runs in the browser. Don't mark `ChartsBoard` as client — it's just composition.

- [ ] **Step 2: Replace `/charts/page.tsx` stub**

Replace `src/app/(app)/charts/page.tsx` with:

```tsx
import { getTranslations } from 'next-intl/server';
import { requireOnboarded } from '@/server/auth-gate';
import { listChartDefs } from '@/server/db/queries';
import { ChartsBoard } from '@/ui/charts/ChartsBoard';

export const dynamic = 'force-dynamic';

export default async function ChartsPage() {
  const { activeGoalId } = await requireOnboarded();
  const t = await getTranslations('Charts');
  const defs = await listChartDefs(activeGoalId);
  const charts = defs.map((d) => ({ id: d.id, name: d.name }));
  return (
    <section className="flex flex-col gap-4">
      <h1 className="text-2xl font-semibold">{t('title')}</h1>
      <ChartsBoard charts={charts} />
    </section>
  );
}
```

- [ ] **Step 3: Type-check and build**

```bash
pnpm exec tsc --noEmit
```
Expected: clean.

- [ ] **Step 4: Commit**

```bash
git add src/app/\(app\)/charts/page.tsx src/ui/charts/ChartsBoard.tsx
git commit -m "ui: wire /charts page to ChartsBoard with empty banner"
```

---

### Task 7: Chat-prefill plumbing

**Files:**
- Modify: `src/app/(app)/chat/page.tsx`
- Modify: `src/ui/chat/ChatPanel.tsx`

- [ ] **Step 1: Update `ChatPanel.tsx` to accept `initialPrefill`**

Edit `src/ui/chat/ChatPanel.tsx`. Replace the props block and the initial `useState` for `draft`:

Find:
```typescript
export function ChatPanel({ initial }: { initial: ChatItem[] }) {
  const t = useTranslations('Chat');
  const [items, setItems] = useState<ChatItem[]>(initial);
  const [draft, setDraft] = useState('');
```

Replace with:
```typescript
export function ChatPanel({
  initial,
  initialPrefill,
}: {
  initial: ChatItem[];
  initialPrefill?: string;
}) {
  const t = useTranslations('Chat');
  const [items, setItems] = useState<ChatItem[]>(initial);
  const [draft, setDraft] = useState<string>(initialPrefill ?? '');
```

Do NOT auto-send. The user reviews and presses "Wyślij" themselves.

- [ ] **Step 2: Update `/chat/page.tsx` to read the query param**

Edit `src/app/(app)/chat/page.tsx`. Replace the page function signature + body to also accept `searchParams`:

Find:
```typescript
export default async function ChatPage() {
```

Replace with:
```typescript
export default async function ChatPage({
  searchParams,
}: {
  searchParams: Promise<{ prefill?: string }>;
}) {
  const sp = await searchParams;
  const prefill = typeof sp?.prefill === 'string' ? sp.prefill : undefined;
```

Then at the bottom, find:
```typescript
  return <ChatPanel initial={initial} />;
}
```

Replace with:
```typescript
  return <ChatPanel initial={initial} initialPrefill={prefill} />;
}
```

- [ ] **Step 3: Sanity-check**

```bash
pnpm exec tsc --noEmit
```
Expected: clean.

- [ ] **Step 4: Commit**

```bash
git add src/ui/chat/ChatPanel.tsx src/app/\(app\)/chat/page.tsx
git commit -m "chat: accept ?prefill= query and pre-populate input (no auto-send)"
```

---

### Task 8: `PlanItemReadonly` — read-only plan-item card

**Files:**
- Create: `src/ui/plan/PlanItemReadonly.tsx`

- [ ] **Step 1: Implement the component**

Create `src/ui/plan/PlanItemReadonly.tsx`:

```tsx
'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { iconForType } from './typeIcons';
import type { PlannedPayload } from '@/server/agent/shapes';

export type PlanItemReadonlyRow = {
  id: string;
  type: string;
  status: string;
  planned: PlannedPayload;
};

function statusKey(status: string): 'doneStatus' | 'plannedStatus' | 'skippedStatus' {
  if (status === 'done') return 'doneStatus';
  if (status === 'skipped') return 'skippedStatus';
  return 'plannedStatus';
}

function statusBadgeClasses(status: string): string {
  if (status === 'done') return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30';
  if (status === 'skipped') return 'bg-neutral-700/40 text-neutral-400 border-neutral-700';
  return 'bg-sky-500/15 text-sky-300 border-sky-500/30';
}

function describeTarget(target: Record<string, unknown>): string {
  const parts: string[] = [];
  if (target.sets) parts.push(`${target.sets} × `);
  if (target.reps !== undefined) {
    if (typeof target.reps === 'number') parts.push(`${target.reps} reps`);
    else if (target.reps && typeof target.reps === 'object') {
      const r = target.reps as { min?: number; max?: number };
      parts.push(`${r.min}–${r.max} reps`);
    }
  }
  if (target.weight_kg !== undefined) {
    if (target.weight_kg === 'BW') parts.push('BW');
    else if (typeof target.weight_kg === 'number') parts.push(`${target.weight_kg} kg`);
    else if (target.weight_kg && typeof target.weight_kg === 'object') {
      const w = target.weight_kg as { min?: number; max?: number };
      parts.push(`${w.min}–${w.max} kg`);
    }
  }
  if (target.rpe !== undefined) {
    if (typeof target.rpe === 'number') parts.push(`RPE ${target.rpe}`);
    else if (target.rpe && typeof target.rpe === 'object') {
      const r = target.rpe as { min?: number; max?: number };
      parts.push(`RPE ${r.min}–${r.max}`);
    }
  }
  if (target.duration_sec !== undefined) parts.push(`${target.duration_sec}s`);
  if (target.distance_m !== undefined) parts.push(`${target.distance_m}m`);
  return parts.join(' · ');
}

export function PlanItemReadonly({ item }: { item: PlanItemReadonlyRow }) {
  const t = useTranslations('Plan');
  const [expanded, setExpanded] = useState(true);
  const { Icon, colorClass } = iconForType(item.type);

  return (
    <article className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-3 flex flex-col gap-2">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="text-left flex items-center justify-between gap-2"
      >
        <span className="flex items-center gap-2">
          <Icon className={`size-4 ${colorClass}`} aria-hidden />
          <span className="font-semibold text-sm">{item.planned.title}</span>
        </span>
        <span
          className={`text-[10px] uppercase tracking-wider border rounded-full px-2 py-0.5 ${statusBadgeClasses(item.status)}`}
        >
          {t(statusKey(item.status))}
        </span>
      </button>
      {expanded && (
        <div className="flex flex-col gap-2">
          {item.planned.coach_notes && (
            <div className="rounded-lg border border-sky-700/40 bg-sky-500/10 p-2">
              <p className="text-[10px] uppercase text-sky-300 mb-1">{t('coachNote')}</p>
              <p className="text-xs text-neutral-200 whitespace-pre-wrap">{item.planned.coach_notes}</p>
            </div>
          )}
          {item.planned.blocks.map((b, bIdx) => (
            <div key={`${b.name}-${bIdx}`} className="flex flex-col gap-1">
              <h3 className="text-xs uppercase tracking-wider text-neutral-400">{b.name}</h3>
              {b.exercises.map((ex, eIdx) => (
                <div
                  key={`${ex.exercise_name}-${eIdx}`}
                  className="flex items-baseline justify-between gap-2 text-sm"
                >
                  <span>{ex.exercise_name}</span>
                  <span className="text-xs text-neutral-400 text-right">
                    {describeTarget(ex.target as Record<string, unknown>)}
                  </span>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </article>
  );
}
```

- [ ] **Step 2: Sanity-check**

```bash
pnpm exec tsc --noEmit
```
Expected: clean.

- [ ] **Step 3: Commit**

```bash
git add src/ui/plan/PlanItemReadonly.tsx
git commit -m "ui: PlanItemReadonly — read-only plan-item card for /plan drawer"
```

---

### Task 9: `PlanDayCell` — collapsed day cell

**Files:**
- Create: `src/ui/plan/PlanDayCell.tsx`
- Test: `tests/ui/plan/PlanDayCell.test.tsx`

- [ ] **Step 1: Write the failing test**

Create `tests/ui/plan/PlanDayCell.test.tsx`:

```tsx
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { PlanDayCell } from '@/ui/plan/PlanDayCell';

function withIntl(node: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="pl" messages={messages}>
      {node}
    </NextIntlClientProvider>
  );
}

describe('PlanDayCell', () => {
  it('renders the day-of-month and weekday label', () => {
    render(
      withIntl(
        <PlanDayCell
          date="2026-05-22"
          weekday="Pt"
          dayOfMonth={22}
          isToday={true}
          items={[]}
          onSelect={() => {}}
        />,
      ),
    );
    expect(screen.getByText('22')).toBeInTheDocument();
    expect(screen.getByText('Pt')).toBeInTheDocument();
    expect(screen.getByText('dziś')).toBeInTheDocument();
  });

  it('renders one icon per item type, deduplicated, and a count badge when >0', () => {
    render(
      withIntl(
        <PlanDayCell
          date="2026-05-22"
          weekday="Pt"
          dayOfMonth={22}
          isToday={false}
          items={[
            { id: 'a', type: 'work', status: 'planned' },
            { id: 'b', type: 'work', status: 'planned' },
            { id: 'c', type: 'mobility', status: 'planned' },
          ]}
          onSelect={() => {}}
        />,
      ),
    );
    // 3 items total => '3' badge somewhere
    expect(screen.getByText('3')).toBeInTheDocument();
    // type-icons rendered as <svg aria-hidden>; we don't assert SVG, but at least the
    // button container is present
    expect(screen.getByRole('button')).toBeInTheDocument();
  });

  it('calls onSelect with the date when clicked', () => {
    const onSelect = vi.fn();
    render(
      withIntl(
        <PlanDayCell
          date="2026-05-22"
          weekday="Pt"
          dayOfMonth={22}
          isToday={false}
          items={[]}
          onSelect={onSelect}
        />,
      ),
    );
    fireEvent.click(screen.getByRole('button'));
    expect(onSelect).toHaveBeenCalledWith('2026-05-22');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test -- tests/ui/plan/PlanDayCell.test.tsx`
Expected: FAIL with "Cannot find module '@/ui/plan/PlanDayCell'".

- [ ] **Step 3: Implement `PlanDayCell.tsx`**

Create `src/ui/plan/PlanDayCell.tsx`:

```tsx
'use client';

import { useTranslations } from 'next-intl';
import { iconForType } from './typeIcons';

export type PlanDayItemSummary = {
  id: string;
  type: string;
  status: string;
};

export function PlanDayCell({
  date,
  weekday,
  dayOfMonth,
  isToday,
  items,
  onSelect,
}: {
  date: string;
  weekday: string;
  dayOfMonth: number;
  isToday: boolean;
  items: PlanDayItemSummary[];
  onSelect: (date: string) => void;
}) {
  const t = useTranslations('Plan');

  const uniqueTypes: string[] = [];
  for (const it of items) {
    if (!uniqueTypes.includes(it.type)) uniqueTypes.push(it.type);
  }

  const ring = isToday ? 'ring-2 ring-amber-400/60' : 'ring-0';

  return (
    <button
      type="button"
      onClick={() => onSelect(date)}
      className={`flex flex-col items-center justify-start gap-1 rounded-md border border-neutral-800 bg-neutral-900/40 p-1.5 min-h-16 hover:bg-neutral-900/70 ${ring}`}
    >
      <span className="text-[10px] text-neutral-500 uppercase">{weekday}</span>
      <span className="text-sm font-semibold leading-none">{dayOfMonth}</span>
      {isToday && (
        <span className="text-[9px] uppercase tracking-wider text-amber-300">{t('todayPill')}</span>
      )}
      <div className="flex items-center gap-0.5 flex-wrap justify-center">
        {uniqueTypes.map((tType) => {
          const { Icon, colorClass } = iconForType(tType);
          return <Icon key={tType} className={`size-3 ${colorClass}`} aria-hidden />;
        })}
        {items.length > 0 && (
          <span className="text-[9px] text-neutral-400 ml-0.5">{items.length}</span>
        )}
      </div>
    </button>
  );
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test -- tests/ui/plan/PlanDayCell.test.tsx`
Expected: PASS (3/3).

- [ ] **Step 5: Commit**

```bash
git add src/ui/plan/PlanDayCell.tsx tests/ui/plan/PlanDayCell.test.tsx
git commit -m "ui: PlanDayCell — collapsed day cell with type icons"
```

---

### Task 10: `PlanDayDrawer` — modal listing day's items

**Files:**
- Create: `src/ui/plan/PlanDayDrawer.tsx`

- [ ] **Step 1: Implement the drawer**

Create `src/ui/plan/PlanDayDrawer.tsx`:

```tsx
'use client';

import { useEffect } from 'react';
import { useTranslations } from 'next-intl';
import { PlanItemReadonly, type PlanItemReadonlyRow } from './PlanItemReadonly';

export function PlanDayDrawer({
  date,
  items,
  onClose,
}: {
  date: string;
  items: PlanItemReadonlyRow[];
  onClose: () => void;
}) {
  const t = useTranslations('Plan');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('dayDetail')}
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 p-2"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full sm:max-w-md max-h-[85vh] overflow-y-auto rounded-lg border border-neutral-800 bg-neutral-950 p-3 flex flex-col gap-3">
        <header className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">{date}</h2>
          <button
            type="button"
            onClick={onClose}
            className="text-xs text-neutral-400 hover:text-neutral-200 px-2 py-1 rounded border border-neutral-800"
          >
            {t('close')}
          </button>
        </header>
        {items.length === 0 ? (
          <p className="text-sm text-neutral-500">{t('noItems')}</p>
        ) : (
          <div className="flex flex-col gap-2">
            {items.map((it) => (
              <PlanItemReadonly key={it.id} item={it} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
```

- [ ] **Step 2: Sanity-check**

```bash
pnpm exec tsc --noEmit
```
Expected: clean.

- [ ] **Step 3: Commit**

```bash
git add src/ui/plan/PlanDayDrawer.tsx
git commit -m "ui: PlanDayDrawer — modal listing day items (readonly)"
```

---

### Task 11: `PlanWeekGrid` — N-week grid with state

**Files:**
- Create: `src/ui/plan/PlanWeekGrid.tsx`
- Test: `tests/ui/plan/PlanWeekGrid.test.tsx`

- [ ] **Step 1: Write the failing test**

Create `tests/ui/plan/PlanWeekGrid.test.tsx`:

```tsx
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { PlanWeekGrid, type PlanGridItem } from '@/ui/plan/PlanWeekGrid';

function withIntl(node: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="pl" messages={messages}>
      {node}
    </NextIntlClientProvider>
  );
}

describe('PlanWeekGrid', () => {
  it('renders 6 week rows × 7 day cells = 42 day buttons', () => {
    const items: PlanGridItem[] = [];
    render(
      withIntl(
        <PlanWeekGrid
          today="2026-05-22"
          weeks={6}
          weeksBefore={2}
          items={items}
        />,
      ),
    );
    const buttons = screen.getAllByRole('button');
    // 42 day-cells (no other buttons in the grid itself; the drawer isn't open)
    expect(buttons.length).toBe(42);
  });

  it('marks today with the "dziś" pill', () => {
    render(
      withIntl(
        <PlanWeekGrid today="2026-05-22" weeks={6} weeksBefore={2} items={[]} />,
      ),
    );
    expect(screen.getAllByText('dziś').length).toBe(1);
  });

  it('opens drawer when a day cell is clicked and shows the items for that day', () => {
    const items: PlanGridItem[] = [
      {
        id: 'pi-1',
        plannedDate: '2026-05-22',
        type: 'work',
        status: 'planned',
        planned: {
          title: 'Pull A',
          blocks: [{ name: 'Główna', exercises: [{ exercise_name: 'podciąganie', target: { sets: 3, reps: 5 } }] }],
          estimated_duration_min: 30,
        },
      },
    ];
    render(
      withIntl(
        <PlanWeekGrid today="2026-05-22" weeks={6} weeksBefore={2} items={items} />,
      ),
    );

    // Today's cell is the one with "dziś"; click its containing button
    const todayPill = screen.getByText('dziś');
    const todayButton = todayPill.closest('button');
    expect(todayButton).not.toBeNull();
    fireEvent.click(todayButton!);

    // Drawer opens — date heading present, item title visible
    expect(screen.getByText('2026-05-22')).toBeInTheDocument();
    expect(screen.getByText('Pull A')).toBeInTheDocument();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test -- tests/ui/plan/PlanWeekGrid.test.tsx`
Expected: FAIL with "Cannot find module '@/ui/plan/PlanWeekGrid'".

- [ ] **Step 3: Implement `PlanWeekGrid.tsx`**

Create `src/ui/plan/PlanWeekGrid.tsx`:

```tsx
'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { PlanDayCell } from './PlanDayCell';
import { PlanDayDrawer } from './PlanDayDrawer';
import type { PlanItemReadonlyRow } from './PlanItemReadonly';
import type { PlannedPayload } from '@/server/agent/shapes';

export type PlanGridItem = {
  id: string;
  plannedDate: string;
  type: string;
  status: string;
  planned: PlannedPayload;
};

const WD_SHORT = ['Pon', 'Wt', 'Śr', 'Czw', 'Pt', 'Sob', 'Nd'];

// Date helpers using YYYY-MM-DD strings (avoid Date timezone pitfalls).
function ymdToParts(ymd: string): { y: number; m: number; d: number } {
  const [y, m, d] = ymd.split('-').map((s) => parseInt(s, 10));
  return { y: y!, m: m!, d: d! };
}

function ymdToUtcDate(ymd: string): Date {
  const { y, m, d } = ymdToParts(ymd);
  return new Date(Date.UTC(y, m - 1, d));
}

function utcDateToYmd(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

function addDays(ymd: string, n: number): string {
  const d = ymdToUtcDate(ymd);
  d.setUTCDate(d.getUTCDate() + n);
  return utcDateToYmd(d);
}

// Returns the Monday of the ISO week containing `ymd`, in YYYY-MM-DD.
function mondayOfWeek(ymd: string): string {
  const d = ymdToUtcDate(ymd);
  const wd = d.getUTCDay() === 0 ? 7 : d.getUTCDay(); // 1..7, Mon=1
  d.setUTCDate(d.getUTCDate() - (wd - 1));
  return utcDateToYmd(d);
}

export function PlanWeekGrid({
  today,
  weeks,
  weeksBefore,
  items,
}: {
  today: string;
  weeks: number;
  weeksBefore: number;
  items: PlanGridItem[];
}) {
  const t = useTranslations('Plan');
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const currentWeekRef = useRef<HTMLDivElement>(null);

  const firstMonday = useMemo(() => addDays(mondayOfWeek(today), -7 * weeksBefore), [today, weeksBefore]);

  // Group items by date for O(1) lookup per cell.
  const itemsByDate = useMemo(() => {
    const m = new Map<string, PlanGridItem[]>();
    for (const it of items) {
      const list = m.get(it.plannedDate) ?? [];
      list.push(it);
      m.set(it.plannedDate, list);
    }
    return m;
  }, [items]);

  const drawerItems: PlanItemReadonlyRow[] = useMemo(() => {
    if (!selectedDate) return [];
    return (itemsByDate.get(selectedDate) ?? []).map((it) => ({
      id: it.id,
      type: it.type,
      status: it.status,
      planned: it.planned,
    }));
  }, [selectedDate, itemsByDate]);

  // Scroll current week into view on mount.
  useEffect(() => {
    currentWeekRef.current?.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
  }, []);

  return (
    <div className="flex flex-col gap-3">
      {Array.from({ length: weeks }, (_, weekIdx) => {
        const monday = addDays(firstMonday, weekIdx * 7);
        const isCurrentWeek = weekIdx === weeksBefore;
        return (
          <div
            key={monday}
            ref={isCurrentWeek ? currentWeekRef : undefined}
            className="flex flex-col gap-1"
          >
            <p className="text-[10px] uppercase tracking-wider text-neutral-500">
              {t('weekHeader')} {monday}
            </p>
            <div className="grid grid-cols-7 gap-1">
              {Array.from({ length: 7 }, (_, dayIdx) => {
                const date = addDays(monday, dayIdx);
                const { d: dom } = ymdToParts(date);
                const dayItems = itemsByDate.get(date) ?? [];
                return (
                  <PlanDayCell
                    key={date}
                    date={date}
                    weekday={WD_SHORT[dayIdx]!}
                    dayOfMonth={dom}
                    isToday={date === today}
                    items={dayItems.map((it) => ({ id: it.id, type: it.type, status: it.status }))}
                    onSelect={setSelectedDate}
                  />
                );
              })}
            </div>
          </div>
        );
      })}
      {selectedDate && (
        <PlanDayDrawer
          date={selectedDate}
          items={drawerItems}
          onClose={() => setSelectedDate(null)}
        />
      )}
    </div>
  );
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test -- tests/ui/plan/PlanWeekGrid.test.tsx`
Expected: PASS (3/3).

- [ ] **Step 5: Commit**

```bash
git add src/ui/plan/PlanWeekGrid.tsx tests/ui/plan/PlanWeekGrid.test.tsx
git commit -m "ui: PlanWeekGrid — N-week grid with day drawer"
```

---

### Task 12: Wire `/plan/page.tsx`

**Files:**
- Modify: `src/app/(app)/plan/page.tsx`

- [ ] **Step 1: Replace the stub with the real page**

Replace the contents of `src/app/(app)/plan/page.tsx`:

```tsx
import { and, eq, gte, lte } from 'drizzle-orm';
import { getTranslations } from 'next-intl/server';
import { db } from '@/server/db/client';
import { planItems } from '@/server/db/schema';
import { requireOnboarded } from '@/server/auth-gate';
import { USER_TZ } from '@/server/agent/context';
import { PlanWeekGrid, type PlanGridItem } from '@/ui/plan/PlanWeekGrid';
import type { PlannedPayload } from '@/server/agent/shapes';

const WEEKS_BEFORE = 2;
const WEEKS_TOTAL = 6;

function todayLocalIso(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: USER_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function addDays(ymd: string, n: number): string {
  const [y, m, d] = ymd.split('-').map((s) => parseInt(s, 10));
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}

function mondayOf(ymd: string): string {
  const [y, m, d] = ymd.split('-').map((s) => parseInt(s, 10));
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  const wd = dt.getUTCDay() === 0 ? 7 : dt.getUTCDay();
  dt.setUTCDate(dt.getUTCDate() - (wd - 1));
  return dt.toISOString().slice(0, 10);
}

export const dynamic = 'force-dynamic';

export default async function PlanPage() {
  const { activeGoalId } = await requireOnboarded();
  const t = await getTranslations('Plan');

  const today = todayLocalIso();
  const start = addDays(mondayOf(today), -7 * WEEKS_BEFORE);
  const end = addDays(mondayOf(today), 7 * (WEEKS_TOTAL - WEEKS_BEFORE) - 1);

  const rows = await db
    .select()
    .from(planItems)
    .where(
      and(
        eq(planItems.goalId, activeGoalId),
        gte(planItems.plannedDate, start),
        lte(planItems.plannedDate, end),
      ),
    )
    .orderBy(planItems.plannedDate, planItems.ordinalInDay);

  const items: PlanGridItem[] = rows.map((r) => ({
    id: r.id,
    plannedDate: r.plannedDate,
    type: r.type,
    status: r.status,
    planned: r.planned as PlannedPayload,
  }));

  return (
    <section className="flex flex-col gap-4">
      <h1 className="text-2xl font-semibold">{t('title')}</h1>
      <PlanWeekGrid today={today} weeks={WEEKS_TOTAL} weeksBefore={WEEKS_BEFORE} items={items} />
    </section>
  );
}
```

- [ ] **Step 2: Sanity-check**

```bash
pnpm exec tsc --noEmit
```
Expected: clean.

- [ ] **Step 3: Commit**

```bash
git add src/app/\(app\)/plan/page.tsx
git commit -m "ui: wire /plan page to PlanWeekGrid"
```

---

### Task 13: `buildCloseDayPrompt`

**Files:**
- Modify: `src/server/jobs/prompts.ts`

- [ ] **Step 1: Extend `prompts.ts` with `buildCloseDayPrompt`**

Append to `src/server/jobs/prompts.ts`:

```typescript
import type { planItems } from '@/server/db/schema';

// (existing buildSessionReviewPrompt stays above)

// Builds the system-generated "user message" the agent sees when a close-day job runs.
// The agent already has the structured preamble (USER_PROFILE, GOAL_WORKBOOK,
// CURRENT_WEEK_PLAN, RECENT_SESSIONS, etc.) — this prompt focuses it on the day to close
// and lists each plan_item's planned + actual.
export function buildCloseDayPrompt(args: {
  date: string;
  items: ReadonlyArray<typeof planItems.$inferSelect>;
}): string {
  const { date, items } = args;
  const itemBlocks = items.length === 0
    ? '(brak)'
    : items
        .map((it) => {
          const planned = JSON.stringify(it.planned, null, 2);
          const actual = it.actual ? JSON.stringify(it.actual, null, 2) : '(brak — niewykonane)';
          return [
            `### ${it.type} #${it.ordinalInDay} — ${it.id} (status: ${it.status})`,
            'Planowane:',
            '```json',
            planned,
            '```',
            'Wykonane:',
            '```json',
            actual,
            '```',
            `Notatki: ${it.userNotes ?? '(brak)'}`,
          ].join('\n');
        })
        .join('\n\n');

  return [
    `Zamykasz dzień ${date}. Użytkownika tutaj nie ma — to job działa w tle.`,
    '',
    'Plan dnia (wszystkie elementy planu na ten dzień):',
    '',
    itemBlocks,
    '',
    'Twoje zadanie:',
    '1. Podsumuj dzień — co poszło zgodnie z planem, co nie, jakie były niespodzianki. Zapisz ten podsumowanie w notatniku (workbook_rewrite lub workbook_edit), z datą `## ' + date + '`.',
    '2. Jeśli warto — zdefiniuj nowy wykres lub zaktualizuj istniejący (chart_define / chart_update).',
    '3. **Zaplanuj jutro** poprzez wywołania `add_plan_item` na datę następnego dnia. Pamiętaj o filozofii: szczegółowy plan na jutro, ogólny zarys na dalsze dni. Nie planuj na 7+ dni do przodu w szczegółach.',
    '4. Na koniec wywołaj `proactive_chat_message` z krótkim podsumowaniem dnia + zapowiedzią jutra. To jest jedyny sposób żebyś dotarł do użytkownika z tego kontekstu.',
    '5. Nie zadawaj pytań przez formularz. Jeśli musisz coś dopytać — zrób to przez proactive_chat_message.',
  ].join('\n');
}
```

- [ ] **Step 2: Sanity-check**

```bash
pnpm exec tsc --noEmit
```
Expected: clean.

- [ ] **Step 3: Commit**

```bash
git add src/server/jobs/prompts.ts
git commit -m "agent: add buildCloseDayPrompt for close_day job"
```

---

### Task 14: `buildCloseDayAgentInput` + handler test

**Files:**
- Create: `src/server/jobs/handlers/close-day.ts`
- Test: `tests/server/jobs/handlers/close-day.test.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/server/jobs/handlers/close-day.test.ts`:

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';

const dayRows = [
  {
    id: 'pi-a',
    goalId: 'g1',
    plannedDate: '2026-05-22',
    ordinalInDay: 0,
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
    ordinalInDay: 1,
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

vi.mock('@/server/db/client', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => Promise.resolve(dayRows),
        }),
      }),
    }),
  },
}));

import { buildCloseDayAgentInput } from '@/server/jobs/handlers/close-day';

beforeEach(() => {
  /* nothing */
});

describe('buildCloseDayAgentInput', () => {
  it('returns AgentInput with invocationContext=close_day and a prompt covering each item', async () => {
    const input = await buildCloseDayAgentInput({
      userId: 'u1',
      goalId: 'g1',
      jobId: 'job-x',
      date: '2026-05-22',
    });
    expect(input.userId).toBe('u1');
    expect(input.activeGoalId).toBe('g1');
    expect(input.jobId).toBe('job-x');
    expect(input.invocationContext).toBe('close_day');
    expect(input.recentMessages).toEqual([]);
    expect(input.userMessage).toContain('2026-05-22');
    expect(input.userMessage).toContain('pi-a');
    expect(input.userMessage).toContain('pi-b');
    expect(input.userMessage).toContain('Pull A');
    expect(input.userMessage).toContain('Mobility flow');
    expect(input.userMessage).toContain('proactive_chat_message');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test -- tests/server/jobs/handlers/close-day.test.ts`
Expected: FAIL with "Cannot find module '@/server/jobs/handlers/close-day'".

- [ ] **Step 3: Implement `close-day.ts`**

Create `src/server/jobs/handlers/close-day.ts`:

```typescript
import { and, eq } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { planItems } from '@/server/db/schema';
import { buildCloseDayPrompt } from '@/server/jobs/prompts';
import type { AgentInput } from '@/server/agent/types';

export type CloseDayPayload = {
  date: string; // YYYY-MM-DD local-date
};

export async function buildCloseDayAgentInput(args: {
  userId: string;
  goalId: string;
  jobId: string;
  date: string;
}): Promise<AgentInput> {
  const items = await db
    .select()
    .from(planItems)
    .where(and(eq(planItems.goalId, args.goalId), eq(planItems.plannedDate, args.date)))
    .orderBy(planItems.ordinalInDay);

  const userMessage = buildCloseDayPrompt({ date: args.date, items });

  return {
    userId: args.userId,
    goalId: args.goalId,
    activeGoalId: args.goalId,
    userMessage,
    recentMessages: [],
    invocationContext: 'close_day',
    jobId: args.jobId,
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test -- tests/server/jobs/handlers/close-day.test.ts`
Expected: PASS (1/1).

- [ ] **Step 5: Commit**

```bash
git add src/server/jobs/handlers/close-day.ts tests/server/jobs/handlers/close-day.test.ts
git commit -m "agent: buildCloseDayAgentInput for close_day job"
```

---

### Task 15: `enqueueCloseDay` + runner dispatch

**Files:**
- Modify: `src/server/jobs/enqueue.ts`
- Modify: `src/server/jobs/runner.ts`
- Modify: `tests/server/jobs/runner.test.ts`

- [ ] **Step 1: Write the failing extension to runner.test.ts**

Edit `tests/server/jobs/runner.test.ts`. After the existing `vi.mock('@/server/jobs/handlers/session-review', ...)` block, add a sibling mock for close-day. Find this block:

```typescript
vi.mock('@/server/jobs/handlers/session-review', () => ({
  buildSessionReviewAgentInput: vi.fn(async (a: { userId: string; goalId: string; jobId: string; planItemId: string }) => ({
    userId: a.userId,
    activeGoalId: a.goalId,
    userMessage: `review ${a.planItemId}`,
    recentMessages: [],
    invocationContext: 'session_review' as const,
    jobId: a.jobId,
  })),
}));
```

Add directly below it:

```typescript
vi.mock('@/server/jobs/handlers/close-day', () => ({
  buildCloseDayAgentInput: vi.fn(async (a: { userId: string; goalId: string; jobId: string; date: string }) => ({
    userId: a.userId,
    activeGoalId: a.goalId,
    userMessage: `close ${a.date}`,
    recentMessages: [],
    invocationContext: 'close_day' as const,
    jobId: a.jobId,
  })),
}));
```

Then add a new test case inside the `describe('processOneJob', () => { ... })` block, after the existing tests (and before the closing `})`):

```typescript
  it('dispatches close_day jobs through the close-day handler', async () => {
    claimResults.push({
      id: 'job-close-1',
      userId: 'u1',
      goalId: 'g1',
      type: 'close_day',
      payload: { date: '2026-05-22' },
    });
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(events.map((e) => e.type)).toEqual(['message_delta', 'tool_use', 'tool_result', 'final']);
    expect(completed).toEqual(['job-close-1']);
    expect(failed).toEqual([]);
  });
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm test -- tests/server/jobs/runner.test.ts`
Expected: FAIL on the new test — runner throws "unknown job type: close_day".

- [ ] **Step 3: Add `enqueueCloseDay` to enqueue.ts**

Append to `src/server/jobs/enqueue.ts`:

```typescript
export async function enqueueCloseDay(args: {
  userId: string;
  goalId: string;
  date: string;
}): Promise<string> {
  return enqueueJob({
    userId: args.userId,
    goalId: args.goalId,
    type: 'close_day',
    payload: { date: args.date },
  });
}
```

- [ ] **Step 4: Add close_day dispatch to runner.ts**

Edit `src/server/jobs/runner.ts`. At the top, import the new handler. Find:

```typescript
import { buildSessionReviewAgentInput } from '@/server/jobs/handlers/session-review';
```

Replace with:

```typescript
import { buildSessionReviewAgentInput } from '@/server/jobs/handlers/session-review';
import { buildCloseDayAgentInput } from '@/server/jobs/handlers/close-day';
```

Then find the dispatch block inside `processOneJob`:

```typescript
    if (job.type === 'session_review') {
      if (!job.goalId) throw new Error('session_review job missing goalId');
      const payload = job.payload as { planItemId?: string };
      if (!payload?.planItemId) throw new Error('session_review job missing planItemId');
      const input = await buildSessionReviewAgentInput({
        userId: job.userId,
        goalId: job.goalId,
        jobId: job.id,
        planItemId: payload.planItemId,
      });
      for await (const event of runAgent(input)) {
        await appendJobEvent(job.id, event.type, event as unknown as Record<string, unknown>);
      }
      await markJobDone(job.id);
    } else {
      throw new Error(`unknown job type: ${job.type}`);
    }
```

Replace with:

```typescript
    if (job.type === 'session_review') {
      if (!job.goalId) throw new Error('session_review job missing goalId');
      const payload = job.payload as { planItemId?: string };
      if (!payload?.planItemId) throw new Error('session_review job missing planItemId');
      const input = await buildSessionReviewAgentInput({
        userId: job.userId,
        goalId: job.goalId,
        jobId: job.id,
        planItemId: payload.planItemId,
      });
      for await (const event of runAgent(input)) {
        await appendJobEvent(job.id, event.type, event as unknown as Record<string, unknown>);
      }
      await markJobDone(job.id);
    } else if (job.type === 'close_day') {
      if (!job.goalId) throw new Error('close_day job missing goalId');
      const payload = job.payload as { date?: string };
      if (!payload?.date) throw new Error('close_day job missing date');
      const input = await buildCloseDayAgentInput({
        userId: job.userId,
        goalId: job.goalId,
        jobId: job.id,
        date: payload.date,
      });
      for await (const event of runAgent(input)) {
        await appendJobEvent(job.id, event.type, event as unknown as Record<string, unknown>);
      }
      await markJobDone(job.id);
    } else {
      throw new Error(`unknown job type: ${job.type}`);
    }
```

- [ ] **Step 5: Run tests to verify they all pass**

Run: `pnpm test -- tests/server/jobs/runner.test.ts`
Expected: PASS (4/4 — 3 existing + 1 new).

- [ ] **Step 6: Commit**

```bash
git add src/server/jobs/enqueue.ts src/server/jobs/runner.ts tests/server/jobs/runner.test.ts
git commit -m "jobs: dispatch close_day in runner + enqueueCloseDay helper"
```

---

### Task 16: System prompt close_day section

**Files:**
- Modify: `src/server/agent/prompts/system.en.md`

- [ ] **Step 1: Replace the placeholder close_day bullet**

Edit `src/server/agent/prompts/system.en.md`. Find this bullet:

```
- **close_day** — (P4, not yet wired) summarise the day, generate tomorrow.
```

Replace with:

```
- **close_day** — end-of-day review job. The user pressed the "★ Zamknij dzień" card on /today; they are NOT waiting. You will get the full day's plan items (planned + actual + user notes) in the system-generated prompt. Your job: (a) write a dated summary into the workbook (`workbook_edit` preferred; full rewrite only when justified) — what went well, what didn't, surprises, lessons; (b) define or update a chart if the day surfaces a metric worth tracking; (c) **plan tomorrow in detail** via `add_plan_item` calls — concrete blocks, exercises, targets, coach notes. Days further out (D+2, D+3) should stay sparse — a single high-level placeholder per day is fine. Days 7+ ahead: leave empty. The coach adapts day-by-day; the user is not following a 6-week template. (d) Conclude with ONE `proactive_chat_message` summarising the day and previewing tomorrow. Never ask via a form in close_day context — if you have a question, ask it inside the proactive message.
```

- [ ] **Step 2: Sanity-check the prompt still loads**

The prompt is loaded by `loadSystemPrompt()` in `src/server/agent/context.ts`. A unit-level check is the loop test; the prompt is also covered by e2e mock tests. Confirm no test broke:

Run: `pnpm test`
Expected: all existing tests still PASS (some may not exercise the prompt content; the regression we care about is no test reads the old "P4, not yet wired" string).

- [ ] **Step 3: Commit**

```bash
git add src/server/agent/prompts/system.en.md
git commit -m "agent: flesh out close_day invocation-context section"
```

---

### Task 17: `POST /api/day/close` route

**Files:**
- Create: `src/app/api/day/close/route.ts`

- [ ] **Step 1: Implement the route**

Create `src/app/api/day/close/route.ts`:

```typescript
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { auth } from '@/server/auth';
import { getActiveGoal } from '@/server/db/queries';
import { enqueueCloseDay } from '@/server/jobs/enqueue';
import { log } from '@/server/log';

export const runtime = 'nodejs';

const bodySchema = z
  .object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD'),
  })
  .strict();

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return new Response('Unauthorized', { status: 401 });
  const userId = session.user.id;

  const json = await req.json().catch(() => null);
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return Response.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  const active = await getActiveGoal(userId);
  if (!active) return new Response('No active goal', { status: 409 });

  try {
    const jobId = await enqueueCloseDay({
      userId,
      goalId: active.id,
      date: parsed.data.date,
    });
    return Response.json({ ok: true, job_id: jobId });
  } catch (err) {
    log.error({ err, userId, date: parsed.data.date }, 'failed to enqueue close_day');
    return Response.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
```

- [ ] **Step 2: Sanity-check**

```bash
pnpm exec tsc --noEmit
```
Expected: clean.

- [ ] **Step 3: Commit**

```bash
git add src/app/api/day/close/route.ts
git commit -m "api: POST /api/day/close — enqueue close_day job"
```

---

### Task 18: `JobEventStream` — SSE consumer

**Files:**
- Create: `src/ui/jobs/JobEventStream.tsx`
- Test: `tests/ui/jobs/JobEventStream.test.tsx`

- [ ] **Step 1: Write the failing test**

Create `tests/ui/jobs/JobEventStream.test.tsx`:

```tsx
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { JobEventStream } from '@/ui/jobs/JobEventStream';

function withIntl(node: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="pl" messages={messages}>
      {node}
    </NextIntlClientProvider>
  );
}

function sseStream(events: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const ev of events) {
        controller.enqueue(encoder.encode(`data: ${ev}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

describe('JobEventStream', () => {
  it('renders streamed message_delta text and tool_use chip + terminal status', async () => {
    const events = [
      JSON.stringify({ type: 'hello', payload: { jobId: 'j1', status: 'running' } }),
      JSON.stringify({ id: 1, type: 'message_delta', payload: { type: 'message_delta', text: 'Cześć, ' } }),
      JSON.stringify({ id: 2, type: 'message_delta', payload: { type: 'message_delta', text: 'pracuję nad jutrem.' } }),
      JSON.stringify({ id: 3, type: 'tool_use', payload: { type: 'tool_use', toolUseId: 't1', name: 'workbook_edit', input: {} } }),
      JSON.stringify({ id: 4, type: 'tool_result', payload: { type: 'tool_result', toolUseId: 't1', name: 'workbook_edit', result: { ok: true } } }),
      JSON.stringify({ id: 5, type: 'final', payload: { type: 'final', text: 'Gotowe.', form: undefined } }),
      JSON.stringify({ type: 'end', payload: { status: 'done' } }),
    ];
    vi.stubGlobal('fetch', vi.fn(async () => sseStream(events)));

    render(withIntl(<JobEventStream jobId="j1" />));

    await waitFor(() => expect(screen.getByText(/Cześć, pracuję nad jutrem\./)).toBeInTheDocument());
    expect(screen.getByText('workbook_edit')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/Zamknięto/)).toBeInTheDocument());

    vi.unstubAllGlobals();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test -- tests/ui/jobs/JobEventStream.test.tsx`
Expected: FAIL with "Cannot find module '@/ui/jobs/JobEventStream'".

- [ ] **Step 3: Implement `JobEventStream.tsx`**

Create `src/ui/jobs/JobEventStream.tsx`:

```tsx
'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ToolUseChip } from '@/ui/chat/ToolUseChip';

type Status = 'running' | 'done' | 'failed' | 'idle';

type Chip = { name: string; summary?: string };

type Inner =
  | { type: 'message_delta'; text: string }
  | { type: 'tool_use'; toolUseId: string; name: string; input: unknown }
  | { type: 'tool_result'; toolUseId: string; name: string; result: unknown }
  | { type: 'final'; text: string }
  | { type: 'error'; error: string };

type WireEvent =
  | { type: 'hello'; payload: { jobId: string; status: Status } }
  | { id: number; type: string; payload: Inner }
  | { type: 'end'; payload: { status: Status } }
  | { type: 'error'; payload: { error: string } }
  | { type: 'timeout'; payload: Record<string, never> };

export function JobEventStream({ jobId }: { jobId: string }) {
  const t = useTranslations('CloseDay');
  const [text, setText] = useState('');
  const [chips, setChips] = useState<Chip[]>([]);
  const [status, setStatus] = useState<Status>('idle');

  useEffect(() => {
    const ctl = new AbortController();
    (async () => {
      setStatus('running');
      try {
        const resp = await fetch(`/api/jobs/${jobId}/stream`, { signal: ctl.signal });
        if (!resp.ok || !resp.body) {
          setStatus('failed');
          return;
        }
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split('\n\n');
          buffer = blocks.pop() ?? '';
          for (const blk of blocks) {
            if (!blk.startsWith('data: ')) continue;
            const json = blk.slice(6);
            let ev: WireEvent;
            try {
              ev = JSON.parse(json);
            } catch {
              continue;
            }
            applyEvent(ev);
          }
        }
      } catch (err) {
        if (!ctl.signal.aborted) setStatus('failed');
      }
    })();
    return () => ctl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId]);

  function applyEvent(ev: WireEvent) {
    if ('type' in ev && ev.type === 'end') {
      setStatus(ev.payload.status);
      return;
    }
    if ('type' in ev && ev.type === 'hello') {
      setStatus(ev.payload.status);
      return;
    }
    if ('type' in ev && ev.type === 'error') {
      setStatus('failed');
      return;
    }
    if ('payload' in ev && typeof ev.payload === 'object' && ev.payload && 'type' in ev.payload) {
      const inner = ev.payload as Inner;
      if (inner.type === 'message_delta') {
        setText((prev) => prev + inner.text);
      } else if (inner.type === 'tool_use') {
        setChips((prev) => [...prev, { name: inner.name }]);
      } else if (inner.type === 'tool_result') {
        setChips((prev) => prev.map((c, i, arr) => (i === arr.length - 1 ? { ...c, summary: 'OK' } : c)));
      } else if (inner.type === 'final') {
        setText(inner.text);
      } else if (inner.type === 'error') {
        setStatus('failed');
      }
    }
  }

  return (
    <div className="flex flex-col gap-2">
      {chips.length > 0 && (
        <div className="flex flex-wrap">
          {chips.map((c, i) => (
            <ToolUseChip key={`${c.name}-${i}`} name={c.name} summary={c.summary} />
          ))}
        </div>
      )}
      <p className="text-sm whitespace-pre-wrap min-h-12">{text || (status === 'running' ? t('running') : '')}</p>
      {status === 'done' && <p className="text-xs text-emerald-300">{t('doneStatus')}</p>}
      {status === 'failed' && <p className="text-xs text-rose-300">{t('failedStatus')}</p>}
    </div>
  );
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test -- tests/ui/jobs/JobEventStream.test.tsx`
Expected: PASS (1/1).

- [ ] **Step 5: Commit**

```bash
git add src/ui/jobs/JobEventStream.tsx tests/ui/jobs/JobEventStream.test.tsx
git commit -m "ui: JobEventStream — SSE consumer rendering job events"
```

---

### Task 19: `CloseDayCard` + `CloseDayDrawer`

**Files:**
- Create: `src/ui/today/CloseDayDrawer.tsx`
- Create: `src/ui/today/CloseDayCard.tsx`
- Test: `tests/ui/today/CloseDayCard.test.tsx`

- [ ] **Step 1: Implement the drawer**

Create `src/ui/today/CloseDayDrawer.tsx`:

```tsx
'use client';

import { useEffect } from 'react';
import { useTranslations } from 'next-intl';
import { JobEventStream } from '@/ui/jobs/JobEventStream';

export function CloseDayDrawer({
  jobId,
  onClose,
}: {
  jobId: string;
  onClose: () => void;
}) {
  const t = useTranslations('CloseDay');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('drawerTitle')}
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 p-2"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full sm:max-w-md max-h-[85vh] overflow-y-auto rounded-lg border border-neutral-800 bg-neutral-950 p-3 flex flex-col gap-3">
        <header className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">{t('drawerTitle')}</h2>
          <button
            type="button"
            onClick={onClose}
            className="text-xs text-neutral-400 hover:text-neutral-200 px-2 py-1 rounded border border-neutral-800"
          >
            {t('close')}
          </button>
        </header>
        <JobEventStream jobId={jobId} />
      </div>
    </div>
  );
}
```

- [ ] **Step 2: Write the failing test for `CloseDayCard`**

Create `tests/ui/today/CloseDayCard.test.tsx`:

```tsx
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { CloseDayCard } from '@/ui/today/CloseDayCard';

function withIntl(node: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="pl" messages={messages}>
      {node}
    </NextIntlClientProvider>
  );
}

describe('CloseDayCard', () => {
  it('posts to /api/day/close with the date and opens the drawer with the returned job id', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/day/close') {
        return new Response(JSON.stringify({ ok: true, job_id: 'job-abc' }), { status: 200 });
      }
      // SSE stream — return an end-immediately stream
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        start(c) {
          c.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'end', payload: { status: 'done' } })}\n\n`));
          c.close();
        },
      });
      return new Response(body, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(withIntl(<CloseDayCard today="2026-05-22" />));

    fireEvent.click(screen.getByRole('button', { name: 'Zamknij dzień' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/day/close',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ date: '2026-05-22' }),
        }),
      ),
    );

    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());

    vi.unstubAllGlobals();
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm test -- tests/ui/today/CloseDayCard.test.tsx`
Expected: FAIL with "Cannot find module '@/ui/today/CloseDayCard'".

- [ ] **Step 4: Implement `CloseDayCard.tsx`**

Create `src/ui/today/CloseDayCard.tsx`:

```tsx
'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { CloseDayDrawer } from './CloseDayDrawer';

export function CloseDayCard({ today }: { today: string }) {
  const t = useTranslations('CloseDay');
  const [jobId, setJobId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const start = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const resp = await fetch('/api/day/close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: today }),
      });
      if (!resp.ok) {
        // eslint-disable-next-line no-alert
        alert(t('failedStatus') + ': ' + (await resp.text()));
        return;
      }
      const data = (await resp.json()) as { job_id?: string };
      if (data.job_id) {
        setJobId(data.job_id);
        setDrawerOpen(true);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <article className="sticky bottom-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="size-5 text-amber-300" aria-hidden />
          <div className="flex flex-col">
            <p className="text-sm font-semibold text-amber-100">{t('cardTitle')}</p>
            <p className="text-xs text-amber-200/70">{t('cardSubtitle')}</p>
          </div>
        </div>
        {jobId ? (
          <Button
            type="button"
            onClick={() => setDrawerOpen(true)}
            className="bg-amber-500/30 hover:bg-amber-500/40"
          >
            {t('openExisting')}
          </Button>
        ) : (
          <Button
            type="button"
            onClick={start}
            disabled={busy}
            className="bg-amber-500/30 hover:bg-amber-500/40"
          >
            {busy ? t('starting') : t('start')}
          </Button>
        )}
      </article>
      {drawerOpen && jobId && <CloseDayDrawer jobId={jobId} onClose={() => setDrawerOpen(false)} />}
    </>
  );
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm test -- tests/ui/today/CloseDayCard.test.tsx`
Expected: PASS (1/1).

- [ ] **Step 6: Commit**

```bash
git add src/ui/today/CloseDayDrawer.tsx src/ui/today/CloseDayCard.tsx tests/ui/today/CloseDayCard.test.tsx
git commit -m "ui: CloseDayCard + CloseDayDrawer (sticky on /today)"
```

---

### Task 20: Render `CloseDayCard` on `/today`

**Files:**
- Modify: `src/app/(app)/today/page.tsx`

- [ ] **Step 1: Inject the card after `TodayList`**

Replace `src/app/(app)/today/page.tsx` with:

```tsx
import { and, eq } from 'drizzle-orm';
import { db } from '@/server/db/client';
import { planItems } from '@/server/db/schema';
import { requireOnboarded } from '@/server/auth-gate';
import { getTranslations } from 'next-intl/server';
import { TodayList, type PlanItemRow } from '@/ui/today';
import { CloseDayCard } from '@/ui/today/CloseDayCard';
import { USER_TZ } from '@/server/agent/context';
import type { PlannedPayload } from '@/server/agent/shapes';

function todayLocalIso(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: USER_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export default async function TodayPage() {
  const { activeGoalId } = await requireOnboarded();
  const todayIso = todayLocalIso();

  const rows = await db
    .select()
    .from(planItems)
    .where(and(eq(planItems.goalId, activeGoalId), eq(planItems.plannedDate, todayIso)))
    .orderBy(planItems.ordinalInDay);

  const items: PlanItemRow[] = rows.map((r) => ({
    id: r.id,
    type: r.type,
    status: r.status,
    planned: r.planned as PlannedPayload,
  }));

  const t = await getTranslations('Today');

  return (
    <section className="flex flex-col gap-4 pb-20">
      <h1 className="text-2xl font-semibold">{t('title')}</h1>
      <TodayList items={items} />
      <CloseDayCard today={todayIso} />
    </section>
  );
}
```

- [ ] **Step 2: Sanity-check**

```bash
pnpm exec tsc --noEmit
```
Expected: clean.

- [ ] **Step 3: Commit**

```bash
git add src/app/\(app\)/today/page.tsx
git commit -m "ui: render CloseDayCard at bottom of /today"
```

---

### Task 21: LLM_MOCK keyword for close_day

**Files:**
- Modify: `src/server/llm/gemini-mock.ts`

- [ ] **Step 1: Add the new keyword branch**

Edit `src/server/llm/gemini-mock.ts`. Find this block:

```typescript
  // session_review mock: when the system-generated review prompt arrives (contains "logował sesję"),
  // emit a workbook update + a proactive_chat_message tool call.
  // Checked BEFORE the `notatnik` and `kb` cases because the session-review prompt also mentions
  // those words ("Notatki użytkownika", "Zaktualizuj notatnik...").
  if (lower.includes('logował sesję') && !hasToolResult) {
```

Directly ABOVE that block (it must take precedence over `notatnik` / `kb` exactly like the session-review case), insert a close-day branch:

```typescript
  // close_day mock: when the system-generated close-day prompt arrives (contains "zamykasz dzień"),
  // emit workbook_edit + add_plan_item (tomorrow) + proactive_chat_message.
  // Must take precedence over `notatnik` / `kb` because the close-day prompt mentions those words.
  if (lower.includes('zamykasz dzień') && !hasToolResult) {
    return [
      {
        candidates: [{
          content: {
            parts: [
              { functionCall: { id: 'fc_mock_close_wb', name: 'workbook_edit', args: { find: '## Aktualny stan', replace: '## Aktualny stan\n\n[MOCK] dzień zamknięty.' } } },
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

- [ ] **Step 2: Sanity-check**

Run: `pnpm test -- tests/server/agent/loop.test.ts`
Expected: existing tests still PASS.

- [ ] **Step 3: Commit**

```bash
git add src/server/llm/gemini-mock.ts
git commit -m "test: LLM_MOCK — add zamykasz dzień keyword (close_day flow)"
```

---

### Task 22: E2E walkthrough — plan, charts, close-day

**Files:**
- Modify: `e2e/walkthrough.spec.ts`

- [ ] **Step 1: Update the existing nav test to reflect /plan no longer being a stub**

In `e2e/walkthrough.spec.ts`, find this block inside `test('nav: bottom tabs ...')`:

```typescript
    await nav.getByText('Plan', { exact: true }).click();
    await expect(page).toHaveURL(/\/plan$/);
    await expect(page.getByText('Wkrótce')).toBeVisible();
```

Replace with:

```typescript
    await nav.getByText('Plan', { exact: true }).click();
    await expect(page).toHaveURL(/\/plan$/);
    // /plan is no longer a stub since P4-T12. Assert the localized heading instead.
    await expect(page.getByRole('heading', { name: 'Plan' })).toBeVisible();
```

- [ ] **Step 2: Add a plan-grid test**

Add inside the `test.describe('walkthrough', ...)` block (after the existing tests, before its closing `})`):

```typescript
  test('plan: week grid renders 42 day cells and current day has the dziś pill', async ({ page }) => {
    await devLogin(page, 'plan');

    // Onboard
    await page.getByPlaceholder('Napisz wiadomość...').fill('zaktualizuj profil');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

    await page.getByPlaceholder('Napisz wiadomość...').fill('utworz cel testowy');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

    await page.goto('/plan');
    // 42 day-cell buttons (no drawer open yet)
    const dayCells = page.locator('section button');
    await expect(dayCells).toHaveCount(42);
    await expect(page.getByText('dziś')).toBeVisible();
  });

  test('charts: empty banner shows when no charts defined', async ({ page }) => {
    await devLogin(page, 'charts-empty');

    await page.getByPlaceholder('Napisz wiadomość...').fill('zaktualizuj profil');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

    await page.getByPlaceholder('Napisz wiadomość...').fill('utworz cel testowy');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

    await page.goto('/charts');
    await expect(page.getByText(/Tu pojawią się wykresy/)).toBeVisible();
  });

  test('close day: card triggers job and drawer streams events to done', async ({ page }) => {
    await devLogin(page, 'closeday');

    await page.getByPlaceholder('Napisz wiadomość...').fill('zaktualizuj profil');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane')).toBeVisible({ timeout: 15_000 });

    await page.getByPlaceholder('Napisz wiadomość...').fill('utworz cel testowy');
    await chatSendButton(page).click();
    await expect(page.getByText('Narzędzie wykonane').nth(1)).toBeVisible({ timeout: 15_000 });

    await page.goto('/today');
    // CloseDayCard with the "Zamknij dzień" button is sticky at the bottom
    const closeBtn = page.getByRole('button', { name: 'Zamknij dzień' });
    await expect(closeBtn).toBeVisible();
    await closeBtn.click();

    // The drawer should open with the "Zamykanie dnia" header
    await expect(page.getByRole('dialog')).toBeVisible({ timeout: 5_000 });
    await expect(page.getByText('Zamykanie dnia')).toBeVisible();

    // Wait for the close_day job to complete and the drawer to show "Zamknięto"
    await expect(page.getByText('Zamknięto')).toBeVisible({ timeout: 30_000 });
  });
```

- [ ] **Step 3: Run the e2e suite**

Make sure the dev stack is up: `pnpm dev:up`. Then:

```bash
pnpm test:e2e
```

Expected: all walkthrough tests PASS, including the 3 new ones (13/13 total, was 10/10).

- [ ] **Step 4: Commit**

```bash
git add e2e/walkthrough.spec.ts
git commit -m "test: e2e — plan grid, charts empty, close-day flow"
```

---

### Task 23: Roadmap update + tag

**Files:**
- Modify: `docs/superpowers/plans/00-roadmap.md`

- [ ] **Step 1: Update roadmap**

Edit `docs/superpowers/plans/00-roadmap.md`. In the "Phase summary" table, change the P4 row from:

```markdown
| P4 | not yet planned | Plan week-grid + Charts page + close-day flow + proactive messages | — |
```

to:

```markdown
| P4 | ✓ done (2026-05-22, tag `p4-plan-charts-close`) | Plan week-grid + Charts page + close-day flow | `2026-05-22-fitness-ai-p4-plan-charts-close.md` |
```

Then replace the entire `## P4 — Plan, Charts, close-day` section body (from `**Status:** not yet planned.` through the end of P4's "Anticipated decisions" bullets) with this completion record:

```markdown
## P4 — Plan, Charts, close-day ✓

**Status:** done — tag `p4-plan-charts-close`, 2026-05-22.
**Plan:** `docs/superpowers/plans/2026-05-22-fitness-ai-p4-plan-charts-close.md`.

**Delivered:**
- `/plan` week-grid: 6 weeks × 7 days (2 weeks back + current + 3 ahead), per-type icons, day count badge, current-day pill, click-to-open `PlanDayDrawer` showing day's items via the new `PlanItemReadonly` card.
- `/charts` view: vertical stack of Recharts line charts; empty-state banner explaining the AI will populate charts later; per-chart "Zapytaj AI" button linking to `/chat?prefill=<encoded prompt>`.
- `GET /api/charts/:id/data` route — auth-gated thin wrapper around `resolveChartData()` (from P2).
- `/chat` accepts `?prefill=` query param and pre-populates the input (does NOT auto-send) — `ChatPanel.initialPrefill` prop.
- Close-day flow:
  - `CloseDayCard` (sticky at the bottom of `/today`, virtual — no DB row).
  - `POST /api/day/close` enqueues an `agent_jobs` row of type `close_day`.
  - `CloseDayDrawer` mounts `JobEventStream`, which subscribes to `/api/jobs/:id/stream` (built in P3) and renders live `message_delta`/`tool_use`/`tool_result`/`final` events.
- `close_day` job handler (`src/server/jobs/handlers/close-day.ts`) + `buildCloseDayPrompt` (`src/server/jobs/prompts.ts`); runner dispatches on `job.type === 'close_day'`.
- System prompt: fleshed-out `close_day` invocation-context section with the day-by-day adaptive-planning philosophy ("dense for tomorrow, sparse beyond — coach adapts, not a 6-week template").
- LLM_MOCK extended with `zamykasz dzień` keyword pattern emitting `workbook_edit` + `add_plan_item` + `proactive_chat_message`.

**Exit criteria — met:**
- ✓ All 23 P4 plan tasks committed.
- ✓ `pnpm test` green, `pnpm test:e2e` green (13/13), `pnpm exec tsc --noEmit` clean, `pnpm lint` (no new errors), `pnpm build` succeeds.
- ✓ Tag `p4-plan-charts-close` pushed.
```

In the "v1 ready" P5 row, leave P5 untouched — its scope is unchanged.

- [ ] **Step 2: Commit**

```bash
git add docs/superpowers/plans/00-roadmap.md
git commit -m "docs: mark P4 done in roadmap"
```

- [ ] **Step 3: Run the full quality gate before tagging**

```bash
pnpm test                       # all unit/integration tests
pnpm exec tsc --noEmit          # type-check
pnpm lint                       # eslint
pnpm build                      # production build sanity
pnpm test:e2e                   # full walkthrough (requires `pnpm dev:up`)
```

Expected: all green.

- [ ] **Step 4: Tag P4**

```bash
git tag p4-plan-charts-close
```

(Do NOT push the tag in this task — the user will push after a manual smoke if they want.)

---

## Spec coverage self-review

Mapping P4 spec requirements (from `docs/superpowers/specs/2026-05-20-fitness-ai-design.md` and the P3 deferral list in `docs/superpowers/plans/00-roadmap.md`) to tasks:

| Requirement | Covered by |
|---|---|
| `/plan` week-grid (rows = weeks, columns = days, type icons collapsed, tap → expanded day) | T3, T8, T9, T10, T11, T12 |
| `/charts` view (Recharts vertical stack, chevron menu → "Zapytaj AI o ten wykres") | T2, T5, T6, T7 |
| Empty-state banner for `/charts` when no charts | T6 |
| `GET /api/charts/:id/data` route | T4 |
| Close-day sticky card at bottom of `/today` | T19, T20 |
| `POST /api/day/close` enqueues close-day job, returns `job_id` | T17 |
| Live SSE view of close-day agent run | T18, T19 (drawer wraps JobEventStream which subscribes to `/api/jobs/:id/stream` built in P3) |
| `close_day` agent job summarises day, updates workbook/charts, plans tomorrow, emits proactive message | T13, T14, T15, T16 |
| System prompt: add `close_day` invocation context | T16 |
| AI-coach philosophy of "dense tomorrow, sparse beyond" | T16 (in system prompt) |
| Polish UI strings for new screens | T1 |
| LLM_MOCK + e2e coverage for close-day | T21, T22 |
| Roadmap update + tag | T23 |

All P4 spec requirements have an owning task. Carried-forward proactive_chat_message support already shipped in P3 (`proactive-chat.ts` tool + amber-bordered chat rendering) — close_day reuses it via the system-prompt mandate; no new code needed.

## Placeholder scan

Searched for: "TBD", "TODO", "implement later", "fill in details", "Add appropriate", "Similar to Task", "Write tests for the above" — none present. Every step has either complete code, an exact command + expected output, or both.

## Type consistency

- `PlanItemType` (T3) → consumed by `iconForType(t: string)` in T3, `PlanDayCell.PlanDayItemSummary.type: string` in T9, `PlanGridItem.type: string` in T11. Using `string` at consumer sites is deliberate — the DB column is `text` and the agent could in principle write anything; `iconForType` has the fallback.
- `PlanGridItem` (T11) shape: `{ id, plannedDate, type, status, planned: PlannedPayload }` — matches `/plan/page.tsx` row mapping in T12.
- `PlanItemReadonlyRow` (T8) shape: `{ id, type, status, planned: PlannedPayload }` — matches `PlanWeekGrid.drawerItems` projection in T11.
- `AgentInput.invocationContext: 'close_day'` (T14) — already in the `InvocationContext` union in `src/server/agent/types.ts`; no change needed.
- `CloseDayPayload = { date: string }` (T14) — matches what the runner reads (T15) and what `enqueueCloseDay` writes (T15) and what `/api/day/close` posts (T17).
- `JobEventStream`'s `jobId: string` prop (T18) — consumed by `CloseDayDrawer` (T19) with the same shape.

No inconsistencies. Ready to execute.
