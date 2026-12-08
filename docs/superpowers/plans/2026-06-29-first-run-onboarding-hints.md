# First-run onboarding hints — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a just-in-time, fire-once onboarding hint layer (adaptive `/today` landing, in-chat plan-ready card, send-on-tap goal chips, autosave + close-day reassurances) so a brand-new user is never dropped onto a dead-end screen.

**Architecture:** Deterministic server triggers, deterministic UI delivery, behavior-gated, **zero schema**. Each hint gates on state the server already derives (goal's first plan created; user has ever logged a set; user has ever closed a day). The coach delivers no hints. Spec: `docs/superpowers/specs/2026-06-29-first-run-onboarding-hints-design.md`.

**Tech Stack:** Next.js 16 App Router, React 19, TypeScript strict (`noUncheckedIndexedAccess`), Drizzle ORM (Postgres), next-intl (single `pl` locale), Vitest 4 + Testing Library + jsdom, Playwright e2e (mock LLM).

## Global Constraints

- **No real LLM or DB in unit tests.** Mock at the module boundary. DB query helpers are not unit-tested (no Postgres host-side) — they are thin mirrors of existing helpers and are covered by e2e. (CLAUDE.md "No real LLM or DB in tests".)
- **All Polish UI strings live in `messages/pl.json`.** No hardcoded Polish in components. English code identifiers; Polish content.
- **shadcn/Base UI quirk:** radios/checkboxes render a visible role element + a hidden input; use `aria-labelledby` patterns (not relevant to this plan's components, but keep in mind for any form work).
- **`@/...` import alias** for everything under `src/`. Server-only code (`@/server/**`) must never be imported by client components except type-only imports.
- **Commits:** imperative, scoped prefix (`ui:`, `chat:`, `db:`, `i18n:`, `test:`, `agent:`). No emoji in commit messages. End each commit body with the `Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>` trailer.
- **Test idiom:** wrap components in `<NextIntlClientProvider locale="pl" messages={messages}>` with `import messages from '@/../messages/pl.json'`. No shared `renderWithIntl` helper exists.
- **`plan_items.type` training filter** is the shared `PLAN_ITEM_TRAINING_TYPES = ['work','mobility','cardio','custom']` (excludes `rest` and `close_day`). Use it, not `ne(type,'rest')`.
- **Gate the full suite before review:** `pnpm exec tsc --noEmit && pnpm test && pnpm lint`, then `pnpm test:e2e`.

---

### Task 1: `daysBetweenIso` date helper (pure)

A timezone-agnostic whole-day delta, used by the Nadchodzące banner's "za N dni" copy. Pure → TDD.

**Files:**
- Modify: `src/lib/format.ts` (add one exported function; it already exports `todayLocalIso`)
- Test: `tests/lib/format.daysBetween.test.ts`

**Interfaces:**
- Produces: `daysBetweenIso(fromIso: string, toIso: string): number` — whole days from `fromIso` to `toIso` (both `'YYYY-MM-DD'`), positive when `toIso` is later.

- [ ] **Step 1: Write the failing test**

```ts
// tests/lib/format.daysBetween.test.ts
import { describe, it, expect } from 'vitest';
import { daysBetweenIso } from '@/lib/format';

describe('daysBetweenIso', () => {
  it('counts whole days forward', () => {
    expect(daysBetweenIso('2026-06-29', '2026-07-02')).toBe(3);
  });
  it('is 1 for the next day', () => {
    expect(daysBetweenIso('2026-06-29', '2026-06-30')).toBe(1);
  });
  it('is 0 for the same day', () => {
    expect(daysBetweenIso('2026-06-29', '2026-06-29')).toBe(0);
  });
  it('crosses a month boundary correctly', () => {
    expect(daysBetweenIso('2026-01-30', '2026-02-02')).toBe(3);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test tests/lib/format.daysBetween.test.ts`
Expected: FAIL — `daysBetweenIso` is not exported.

- [ ] **Step 3: Add the implementation to `src/lib/format.ts`**

Append (near `todayLocalIso`):

```ts
// Whole days from `fromIso` to `toIso` (both 'YYYY-MM-DD'), computed at UTC midnight so it's
// timezone-agnostic. Positive when `toIso` is later. Used by the /today "Nadchodzące" banner.
export function daysBetweenIso(fromIso: string, toIso: string): number {
  const from = new Date(`${fromIso}T00:00:00Z`).getTime();
  const to = new Date(`${toIso}T00:00:00Z`).getTime();
  return Math.round((to - from) / 86_400_000);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test tests/lib/format.daysBetween.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/lib/format.ts tests/lib/format.daysBetween.test.ts
git commit -m "$(cat <<'EOF'
ui: add daysBetweenIso date helper for the upcoming-day banner

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 2: DB query helpers (no-DB; verified by e2e)

Four thin Drizzle helpers mirroring existing patterns in `queries.ts`. Not unit-tested (no Postgres host-side; see Global Constraints) — verified by tsc + the e2e in Task 10.

**Files:**
- Modify: `src/server/db/queries.ts` (append four helpers; all needed operators/tables already imported)

**Interfaces:**
- Produces:
  - `getNextTrainingDay(goalId: string, afterIso: string)` → earliest `plan_items` row with `plannedDate > afterIso` and a training type, or `null`.
  - `countPlanItems(goalId: string): Promise<number>`
  - `hasEverLoggedSet(userId: string): Promise<boolean>`
  - `hasEverClosedDay(userId: string): Promise<boolean>`

- [ ] **Step 1: Confirm imports present**

`queries.ts` already imports `and, count, eq, gt, inArray, isNotNull, sql` from `drizzle-orm`, plus `goals, planItems, PLAN_ITEM_TRAINING_TYPES, daySummaries` from `./schema`. No import changes needed. (Verify by reading the top of the file; add any missing name to the existing import lists if tsc complains.)

- [ ] **Step 2: Append the four helpers to `src/server/db/queries.ts`**

```ts
// Earliest planned TRAINING day strictly after `afterIso` (skips rest/close_day via the
// shared training-types filter). Powers the /today "Nadchodzące" look-ahead when today is
// empty. Mirrors findUnreportedTraining's shape.
export async function getNextTrainingDay(goalId: string, afterIso: string) {
  const rows = await db
    .select()
    .from(planItems)
    .where(
      and(
        eq(planItems.goalId, goalId),
        gt(planItems.plannedDate, afterIso),
        inArray(planItems.type, [...PLAN_ITEM_TRAINING_TYPES]),
      ),
    )
    .orderBy(planItems.plannedDate)
    .limit(1);
  return rows[0] ?? null;
}

// Total plan_items for a goal. Used to detect the goal's FIRST plan (0 -> >0 across a turn)
// for the plan-ready CTA. Mirrors countProactiveForUser.
export async function countPlanItems(goalId: string): Promise<number> {
  const rows = await db.select({ n: count() }).from(planItems).where(eq(planItems.goalId, goalId));
  return rows[0]?.n ?? 0;
}

// Has the user ever logged (or drafted) a session, across any goal? Gates the one-time
// autosave reassurance on /today. `actual IS NOT NULL` = the logger has been touched.
export async function hasEverLoggedSet(userId: string): Promise<boolean> {
  const rows = await db
    .select({ one: sql`1` })
    .from(planItems)
    .innerJoin(goals, eq(planItems.goalId, goals.id))
    .where(and(eq(goals.userId, userId), isNotNull(planItems.actual)))
    .limit(1);
  return rows.length > 0;
}

// Has the user ever closed a day, across any goal? day_summaries carries user_id directly,
// so no join. Gates the one-time close-day explainer on /today.
export async function hasEverClosedDay(userId: string): Promise<boolean> {
  const rows = await db
    .select({ one: sql`1` })
    .from(daySummaries)
    .where(eq(daySummaries.userId, userId))
    .limit(1);
  return rows.length > 0;
}
```

- [ ] **Step 3: Typecheck**

Run: `pnpm exec tsc --noEmit`
Expected: PASS (no type errors).

- [ ] **Step 4: Commit**

```bash
git add src/server/db/queries.ts
git commit -m "$(cat <<'EOF'
db: add query helpers for first-run hints (next-training, plan count, logged/closed flags)

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 3: `UpcomingView` component + Today i18n

The read-only "Nadchodzące" view: a banner + the reused `/plan` read-only renderer.

**Files:**
- Create: `src/ui/today/UpcomingView.tsx`
- Modify: `messages/pl.json` (`Today` namespace: add `upcomingBanner`, `upcomingRelative`)
- Test: `tests/ui/today/UpcomingView.test.tsx`

**Interfaces:**
- Consumes: `daysBetweenIso` (Task 1); `PlanItemReadonly` + `PlanItemReadonlyRow` from `@/ui/plan/PlanItemReadonly`; `ExerciseVideoInfo` from `./TodayList`.
- Produces: `UpcomingView({ item: PlanItemReadonlyRow; videos?: Record<string, ExerciseVideoInfo>; date: string; today: string })`.

- [ ] **Step 1: Add the i18n keys to `messages/pl.json` `Today`**

Add inside the `Today` object (e.g. after `emptyPrefill`):

```json
    "upcomingBanner": "Najbliższy trening: {day} · {when}",
    "upcomingRelative": "{days, plural, =1 {jutro} =2 {pojutrze} other {za # dni}}",
```

- [ ] **Step 2: Write the failing test**

```tsx
// tests/ui/today/UpcomingView.test.tsx
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { UpcomingView } from '@/ui/today/UpcomingView';
import type { PlanItemReadonlyRow } from '@/ui/plan/PlanItemReadonly';

const item: PlanItemReadonlyRow = {
  id: 'c3d4e5f6-3333-4444-8555-666677778888',
  type: 'work',
  status: 'planned',
  planned: {
    title: 'Pull A',
    blocks: [
      { name: 'Główna', exercises: [{ exercise_name: 'podciąganie', target: { sets: 3, reps: 5 } }] },
    ],
    estimated_duration_min: 30,
  },
};

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>{ui}</NextIntlClientProvider>
);

describe('UpcomingView', () => {
  it('renders the next-training banner (weekday + "za N dni") and the read-only session', () => {
    render(wrap(<UpcomingView item={item} date="2026-07-02" today="2026-06-29" />));
    // weekday is locale-formatted; assert the stable prefix + relative tail, not the exact word
    expect(screen.getByText(/Najbliższy trening: .+ · za 3 dni/)).toBeInTheDocument();
    expect(screen.getByText('Pull A')).toBeInTheDocument();
  });

  it('uses "jutro" for the next day', () => {
    render(wrap(<UpcomingView item={item} date="2026-06-30" today="2026-06-29" />));
    expect(screen.getByText(/Najbliższy trening: .+ · jutro/)).toBeInTheDocument();
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm test tests/ui/today/UpcomingView.test.tsx`
Expected: FAIL — `UpcomingView` module not found.

- [ ] **Step 4: Create `src/ui/today/UpcomingView.tsx`**

```tsx
'use client';

import { useTranslations } from 'next-intl';
import { PlanItemReadonly, type PlanItemReadonlyRow } from '@/ui/plan/PlanItemReadonly';
import type { ExerciseVideoInfo } from './TodayList';
import { daysBetweenIso } from '@/lib/format';

// Shown on /today when nothing is planned today but a future training day exists. A read-only
// preview of the next session so the screen is never a dead-end right after the plan is created
// (the onboarding plan usually starts tomorrow, not today). Reuses the /plan read-only renderer.
export function UpcomingView({
  item,
  videos,
  date,
  today,
}: {
  item: PlanItemReadonlyRow;
  videos?: Record<string, ExerciseVideoInfo>;
  date: string;
  today: string;
}) {
  const t = useTranslations('Today');
  const weekday = new Intl.DateTimeFormat('pl-PL', { weekday: 'long', timeZone: 'UTC' }).format(
    new Date(`${date}T00:00:00Z`),
  );
  const when = t('upcomingRelative', { days: daysBetweenIso(today, date) });
  return (
    <div className="flex flex-col gap-3">
      <div className="rounded-2xl border border-sky-500/20 bg-sky-500/5 px-4 py-3 text-sm text-sky-200">
        {t('upcomingBanner', { day: weekday, when })}
      </div>
      <PlanItemReadonly item={item} videos={videos} />
    </div>
  );
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm test tests/ui/today/UpcomingView.test.tsx`
Expected: PASS (2 tests).

- [ ] **Step 6: Commit**

```bash
git add src/ui/today/UpcomingView.tsx tests/ui/today/UpcomingView.test.tsx messages/pl.json
git commit -m "$(cat <<'EOF'
ui: add UpcomingView (read-only next-training preview) for /today

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 4: Wire the `/today` adaptive cascade (page + TodayClient)

When today has no items but a future training day exists, render `UpcomingView` instead of the empty-state CTA. The empty-CTA stays the fallback when there's no upcoming training.

**Files:**
- Modify: `src/app/(app)/today/page.tsx` (fetch upcoming when today is empty; pass props)
- Modify: `src/ui/today/TodayClient.tsx` (new props; branch to `UpcomingView`)
- Test: `tests/ui/today/TodayClient.test.tsx` (create)

**Interfaces:**
- Consumes: `getNextTrainingDay` (Task 2); `UpcomingView` (Task 3); `PlanItemReadonlyRow`; `resolveExerciseVideos` (already imported in page).
- Produces: `TodayClient` gains props `upcoming?: PlanItemReadonlyRow | null`, `upcomingVideos?: Record<string, ExerciseVideoInfo>`, `upcomingDate?: string`.

- [ ] **Step 1: Write the failing test (TodayClient cascade)**

```tsx
// tests/ui/today/TodayClient.test.tsx
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { TodayClient } from '@/ui/today/TodayClient';
import type { PlanItemReadonlyRow } from '@/ui/plan/PlanItemReadonly';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/ui/jobs/useRunningJobs', () => ({ useRunningJobs: () => ({ jobs: [] }) }));
vi.mock('@/ui/jobs/useJobDone', () => ({ useJobDone: () => {} }));
vi.mock('@/ui/today/useCloseDay', () => ({
  useCloseDay: () => ({ jobId: null, adopt: vi.fn(), clear: vi.fn() }),
}));

const upcoming: PlanItemReadonlyRow = {
  id: 'd4e5f6a7-4444-4555-8666-777788889999',
  type: 'work',
  status: 'planned',
  planned: {
    title: 'Pull A (upcoming)',
    blocks: [{ name: 'Główna', exercises: [{ exercise_name: 'podciąganie', target: { sets: 3, reps: 5 } }] }],
    estimated_duration_min: 30,
  },
};

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>{ui}</NextIntlClientProvider>
);

describe('TodayClient adaptive landing', () => {
  it('shows the upcoming view when today is empty but a future training day exists', () => {
    render(
      wrap(
        <TodayClient items={[]} today="2026-06-29" upcoming={upcoming} upcomingDate="2026-07-02" />,
      ),
    );
    expect(screen.getByText(/Najbliższy trening:/)).toBeInTheDocument();
    expect(screen.getByText('Pull A (upcoming)')).toBeInTheDocument();
    // The dead-end empty-CTA must NOT render in this state.
    expect(screen.queryByRole('link', { name: messages.Today.emptyCta })).not.toBeInTheDocument();
  });

  it('falls back to the empty-CTA when there is no upcoming training', () => {
    render(wrap(<TodayClient items={[]} today="2026-06-29" upcoming={null} />));
    expect(screen.getByRole('link', { name: messages.Today.emptyCta })).toBeInTheDocument();
    expect(screen.queryByText(/Najbliższy trening:/)).not.toBeInTheDocument();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm test tests/ui/today/TodayClient.test.tsx`
Expected: FAIL — `TodayClient` does not accept `upcoming` / does not render the banner.

- [ ] **Step 3: Add props + branch to `src/ui/today/TodayClient.tsx`**

Add the import near the other today imports:

```tsx
import { UpcomingView } from './UpcomingView';
import type { PlanItemReadonlyRow } from '@/ui/plan/PlanItemReadonly';
```

Extend the props destructure + type (add the three new optional props alongside the existing ones):

```tsx
  upcoming = null,
  upcomingVideos,
  upcomingDate,
}: {
  // ...existing prop types unchanged...
  // Set when today has no items but a future training day exists — renders a read-only
  // preview instead of the dead-end empty state.
  upcoming?: PlanItemReadonlyRow | null;
  upcomingVideos?: Record<string, ExerciseVideoInfo>;
  upcomingDate?: string;
}) {
```

Replace the existing `<TodayList ... />` render with the cascade (keep the surrounding `<RestTimerProvider>`, banners, `CloseDayCard`, and toast exactly as they are):

```tsx
      {items.length === 0 && upcoming ? (
        <UpcomingView item={upcoming} videos={upcomingVideos} date={upcomingDate ?? today} today={today} />
      ) : (
        <TodayList
          items={items}
          videos={videos}
          closeDay={dayClosed ? undefined : closeDay}
          readOnly={dayClosed}
          durableChatTurns={durableChatTurns}
        />
      )}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm test tests/ui/today/TodayClient.test.tsx`
Expected: PASS (2 tests).

- [ ] **Step 5: Fetch upcoming in `src/app/(app)/today/page.tsx`**

Add imports:

```tsx
import { getDaySummary, listUnclosedDays, getNextTrainingDay } from '@/server/db/queries';
import type { PlanItemReadonlyRow } from '@/ui/plan/PlanItemReadonly';
```

After the existing `items` mapping (and before/near the `videos` resolve), add:

```tsx
  // Only look ahead when today is empty. The next training day (skipping rest) becomes a
  // read-only preview so /today is never a dead-end right after the plan is created.
  const upcomingRowDb = items.length === 0 ? await getNextTrainingDay(selectedGoalId, todayIso) : null;
  const upcoming: PlanItemReadonlyRow | null = upcomingRowDb
    ? {
        id: upcomingRowDb.id,
        type: upcomingRowDb.type,
        status: upcomingRowDb.status,
        planned: upcomingRowDb.planned as PlannedPayload,
        actual: upcomingRowDb.actual as ActualPayload | null,
      }
    : null;
  const upcomingVideos = upcoming ? await resolveExerciseVideos([upcoming.planned]) : undefined;
```

Pass them into `<TodayClient ... />` (add after `durableChatTurns={...}`):

```tsx
        upcoming={upcoming}
        upcomingVideos={upcomingVideos}
        upcomingDate={upcomingRowDb?.plannedDate}
```

- [ ] **Step 6: Typecheck + run the today test suite**

Run: `pnpm exec tsc --noEmit && pnpm test tests/ui/today/`
Expected: PASS (TodayClient, TodayList, UpcomingView all green).

- [ ] **Step 7: Commit**

```bash
git add src/app/(app)/today/page.tsx src/ui/today/TodayClient.tsx tests/ui/today/TodayClient.test.tsx
git commit -m "$(cat <<'EOF'
ui: adaptive /today landing — show next-training preview when today is empty

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 5: Chat welcome chips send on tap

The four example-goal chips currently only prefill the composer. Make a tap send the goal immediately.

**Files:**
- Modify: `src/ui/chat/ChatPanel.tsx` (the welcome-card chips' `onClick`)
- Test: `tests/ui/chat/ChatPanel.welcome.test.tsx` (create; mirror `tests/ui/chat/ChatPanel.form.test.tsx` for ChatPanel's required props + the `useChatStream` mock shape)

**Interfaces:**
- Consumes: `send` from `useChatStream` (already destructured in ChatPanel as `send`). Signature: `send(message: string, formAnswers?, photoIds?, clipId?) => Promise<'sent' | 'rejected'>`.

- [ ] **Step 1: Read `tests/ui/chat/ChatPanel.form.test.tsx`**

It already renders `ChatPanel` with a mocked `@/ui/chat/useChatStream` and the full required prop set. Copy its imports, the `vi.mock('@/ui/chat/useChatStream', …)` block, and the render props for the new test (set `hasActiveGoal={false}` and `initial={[]}` so the welcome card renders).

- [ ] **Step 2: Write the failing test**

```tsx
// tests/ui/chat/ChatPanel.welcome.test.tsx
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';

const send = vi.fn().mockResolvedValue('sent');

// Mirror the mock shape from ChatPanel.form.test.tsx (include every field ChatPanel destructures).
vi.mock('@/ui/chat/useChatStream', () => ({
  useChatStream: () => ({
    items: [],
    busy: false,
    busyRejected: false,
    durableTurnActive: false,
    send,
    submitForm: vi.fn(),
    appendProactive: vi.fn(),
    runReconcile: vi.fn(),
    forceSettleTurn: vi.fn(),
    retryFailedTurn: vi.fn(),
  }),
}));

// (Add the same module mocks ChatPanel.form.test.tsx uses, e.g. next/navigation, if required.)

import { ChatPanel } from '@/ui/chat/ChatPanel';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>{ui}</NextIntlClientProvider>
);

describe('ChatPanel welcome chips', () => {
  it('sends the example goal immediately when a chip is tapped', () => {
    // Use the same required props as ChatPanel.form.test.tsx, but with an empty thread + no goal.
    render(
      wrap(
        <ChatPanel
          initial={[]}
          hasActiveGoal={false}
          vapidPublicKey=""
          notifyMuted={false}
          durableChatTurns={false}
        />,
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: messages.Chat.exampleGoal1 }));
    expect(send).toHaveBeenCalledWith(messages.Chat.exampleGoal1);
  });
});
```

(If `ChatPanel` requires additional props, copy them verbatim from `ChatPanel.form.test.tsx`.)

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm test tests/ui/chat/ChatPanel.welcome.test.tsx`
Expected: FAIL — the chip calls `setDraft`, not `send`; `send` not called.

- [ ] **Step 4: Change the chip `onClick` in `src/ui/chat/ChatPanel.tsx`**

Replace:

```tsx
                  onClick={() => setDraft(t(k))}
```

with:

```tsx
                  onClick={() => void send(t(k))}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm test tests/ui/chat/ChatPanel.welcome.test.tsx`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/ui/chat/ChatPanel.tsx tests/ui/chat/ChatPanel.welcome.test.tsx
git commit -m "$(cat <<'EOF'
chat: send example-goal chip on tap instead of only prefilling

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 6: Plan-ready CTA — type union + card branch

Extend the `metadata.cta` union with `'plan_ready'` everywhere it's declared, and add the render branch. (Stamping wired in Task 7.)

**Files:**
- Modify: `src/server/agent/types.ts` (canonical union)
- Modify: `src/ui/chat/CtaCard.tsx` (`CtaKind` + branch + `PlanReadyCta`)
- Modify: `src/ui/chat/historyItems.ts` (`HistoryMetadata.cta`)
- Modify: `src/ui/chat/chatClient.ts` (the `final` shape, the `ChatItem` shape, and the runtime narrowing guard)
- Modify: `messages/pl.json` (`Cta`: `planReadyTitle`, `planReadyCta`)
- Test: `tests/ui/chat/CtaCard.test.tsx` (extend — it already exists)

**Interfaces:**
- Produces: `cta` may be `'plan_ready'`; `CtaCard` renders a non-gated card with a `/today` link.

- [ ] **Step 1: Add the i18n keys to `messages/pl.json` `Cta`**

Add inside the `Cta` object:

```json
    "planReadyTitle": "Twój plan jest gotowy 🎉",
    "planReadyCta": "Zobacz plan",
```

- [ ] **Step 2: Write the failing test (extend `tests/ui/chat/CtaCard.test.tsx`)**

Add this case (use the file's existing imports/wrap helper):

```tsx
  it('renders the plan-ready card with a link to /today', async () => {
    render(wrap(<CtaCard cta="plan_ready" vapidPublicKey="" />));
    const link = await screen.findByRole('link', { name: messages.Cta.planReadyCta });
    expect(link).toHaveAttribute('href', '/today');
    expect(screen.getByText(messages.Cta.planReadyTitle)).toBeInTheDocument();
  });
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm test tests/ui/chat/CtaCard.test.tsx`
Expected: FAIL — TS/runtime: `'plan_ready'` is not assignable to `CtaKind`, and no branch renders it.

- [ ] **Step 4: Extend every union declaration to include `'plan_ready'`**

- `src/server/agent/types.ts` — the `cta?:` line inside `ChatMessageMetadata`:
  ```ts
  cta?: 'install_pwa' | 'enable_notifications' | 'plan_ready';
  ```
- `src/ui/chat/historyItems.ts` — the `cta?:` line inside `HistoryMetadata`:
  ```ts
  cta?: 'install_pwa' | 'enable_notifications' | 'plan_ready';
  ```
- `src/ui/chat/chatClient.ts` — both the `final`-event shape and the `ChatItem` assistant shape (the two `cta?:` lines):
  ```ts
  cta?: 'install_pwa' | 'enable_notifications' | 'plan_ready';
  ```
  and the runtime narrowing guard (so the value isn't dropped at the client boundary). Find:
  ```ts
  ...(obj.cta === 'install_pwa' || obj.cta === 'enable_notifications'
  ```
  and add the third alternative:
  ```ts
  ...(obj.cta === 'install_pwa' || obj.cta === 'enable_notifications' || obj.cta === 'plan_ready'
  ```
  (Match the exact existing expression — keep the trailing `? { cta: obj.cta } : {}` etc. unchanged.)

- [ ] **Step 5: Add the `CtaKind` member + the render branch in `src/ui/chat/CtaCard.tsx`**

Update the type at the top:

```ts
export type CtaKind = 'install_pwa' | 'enable_notifications' | 'plan_ready';
```

Add the branch in the `CtaCard` switch (after the `enable_notifications` line):

```tsx
  if (cta === 'plan_ready') return <PlanReadyCta />;
```

Add the subcomponent (next to `InstallCta` / `NotifyCta`; `Link` and `CARD_CLASS` are already in scope):

```tsx
// First-plan handoff. Stamped server-side on the assistant message of the turn that created
// the goal's first plan (0 -> >0 plan items). No capability gate — always renders the jump to
// /today, which lands on Dziś or the Nadchodzące preview as appropriate.
function PlanReadyCta() {
  const t = useTranslations('Cta');
  return (
    <div className={CARD_CLASS}>
      <span className="flex-1">{t('planReadyTitle')}</span>
      <Link
        href="/today"
        className="rounded-md bg-emerald-600 px-3 py-1 font-medium text-white transition-colors hover:bg-emerald-500"
      >
        {t('planReadyCta')}
      </Link>
    </div>
  );
}
```

- [ ] **Step 6: Run test + typecheck**

Run: `pnpm test tests/ui/chat/CtaCard.test.tsx && pnpm exec tsc --noEmit`
Expected: PASS; no type errors (the union flows end-to-end).

- [ ] **Step 7: Commit**

```bash
git add src/server/agent/types.ts src/ui/chat/CtaCard.tsx src/ui/chat/historyItems.ts src/ui/chat/chatClient.ts messages/pl.json tests/ui/chat/CtaCard.test.tsx
git commit -m "$(cat <<'EOF'
chat: add plan_ready CTA card + extend cta metadata union

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 7: Stamp `plan_ready` on first plan creation (both persist paths)

Detect the goal's first plan (plan items `0 → >0` across the turn) and stamp the assistant message — in **both** the off-path route and the durable job handler. Plus a negative prompt line so the coach doesn't give navigation instructions.

**Files:**
- Modify: `src/app/api/chat/route.ts` (count before/after; widen local `cta` type; set `plan_ready`)
- Modify: `src/server/jobs/handlers/chat-turn.ts` (mirror the same)
- Modify: `src/server/agent/prompts/system.en.md` (one negative line in the Onboarding section)

**Interfaces:**
- Consumes: `countPlanItems` (Task 2); the existing `finalMetadata`/`cta` machinery in both files.

**Note on testing:** triggering "first plan created in a turn" deterministically through the e2e mock would require a new mock keyword, which `pnpm test:e2e` can serve **stale** (known gotcha — newly-added mock branches aren't reliably picked up). So this task is covered by tsc + the `CtaCard` branch test (Task 6) + manual verification, mirroring the already-proven `enable_notifications` stamping pattern in the same files. Do **not** add a new mock branch for this.

- [ ] **Step 1: Edit `src/app/api/chat/route.ts`**

Import `countPlanItems` (add to the existing `@/server/db/queries` import).

Before the agent run loop (where `selectedGoalId` is known, near the `unclosedBefore` computation), capture the count:

```ts
  const planCountBefore = selectedGoalId ? await countPlanItems(selectedGoalId) : 0;
```

Widen the local cta type (currently `let cta: 'enable_notifications' | undefined;`):

```ts
  let cta: 'enable_notifications' | 'plan_ready' | undefined;
```

After the existing `enable_notifications` block (and before `finalMetadata` is built), add the first-plan check. Use the end-of-turn goal so a mid-turn `create_goal` is counted correctly:

```ts
    // First plan ever for this goal (0 -> >0 across the turn): hand the user off to /today.
    // Doesn't override a notifications CTA (mutually exclusive in practice: plan_ready is
    // onboarding, enable_notifications is a comeback reconcile).
    if (!cta && !errored) {
      const planGoalId = finalGoalId ?? selectedGoalId;
      if (planGoalId && planCountBefore === 0 && (await countPlanItems(planGoalId)) > 0) {
        cta = 'plan_ready';
      }
    }
```

(The existing `...(cta ? { cta } : {})` spread in `finalMetadata` now carries `plan_ready` to both the live `final` event and the persisted row — no further change there.)

- [ ] **Step 2: Mirror in `src/server/jobs/handlers/chat-turn.ts`**

Import `countPlanItems`. Capture `planCountBefore` before the agent run (where `selectedGoalId`/`unclosedBefore` are computed). Widen `let cta: 'enable_notifications' | undefined;` to include `'plan_ready'`. After the existing notifications block, add the identical check (use the handler's user/goal variables — `job.userId`, `finalGoalId ?? selectedGoalId`, and `overBudget` in the guard to match the surrounding style):

```ts
    if (!cta && !errored && !overBudget) {
      const planGoalId = finalGoalId ?? selectedGoalId;
      if (planGoalId && planCountBefore === 0 && (await countPlanItems(planGoalId)) > 0) {
        cta = 'plan_ready';
      }
    }
```

- [ ] **Step 3: Add the negative prompt line to `src/server/agent/prompts/system.en.md`**

In the `# Onboarding (when no active goal exists)` section, append to step 4 (the "deliver a provisional starter plan" step) a sentence:

```
Do NOT tell the user to open a tab or "go to Dziś / the plan view" — the app surfaces the plan and a jump link on its own. Just deliver the plan and your reasoning warmly in chat.
```

- [ ] **Step 4: Typecheck + full unit suite**

Run: `pnpm exec tsc --noEmit && pnpm test`
Expected: PASS. (No existing test asserts the absence of `plan_ready`; the notifications-CTA tests still pass because `plan_ready` is only set when `!cta`.)

- [ ] **Step 5: Commit**

```bash
git add src/app/api/chat/route.ts src/server/jobs/handlers/chat-turn.ts src/server/agent/prompts/system.en.md
git commit -m "$(cat <<'EOF'
chat: stamp plan_ready CTA on a goal's first plan (both persist paths)

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 8: Autosave + close-day hints in SessionLogger (D & E)

Two one-time, behavior-gated inline hints, threaded from the page through the today stack.

**Files:**
- Modify: `src/app/(app)/today/page.tsx` (compute `showAutosaveHint`/`showCloseDayHint`; pass down)
- Modify: `src/ui/today/TodayClient.tsx` → `TodayList.tsx` → `PlanItemCard.tsx` → `SessionLogger.tsx` (thread two booleans)
- Modify: `messages/pl.json` (`Today`: `autosaveHint`, `closeDayHint`)
- Test: `tests/ui/today/SessionLogger.test.tsx` (create)

**Interfaces:**
- Consumes: `hasEverLoggedSet`, `hasEverClosedDay` (Task 2); the auth context's `userId`.
- Produces: `SessionLogger` gains `showAutosaveHint?: boolean`, `showCloseDayHint?: boolean`. Each intermediate component forwards them.

- [ ] **Step 1: Add the i18n keys to `messages/pl.json` `Today`**

```json
    "autosaveHint": "Zmiany zapisują się automatycznie.",
    "closeDayHint": "Zamknięcie dnia podsumuje trening i przygotuje kolejny.",
```

- [ ] **Step 2: Write the failing test (SessionLogger)**

```tsx
// tests/ui/today/SessionLogger.test.tsx
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { SessionLogger } from '@/ui/today/SessionLogger';
import type { PlannedPayload } from '@/server/agent/shapes';

const planned: PlannedPayload = {
  title: 'X',
  blocks: [{ name: 'B', exercises: [{ exercise_name: 'podciąganie', target: { sets: 1, reps: 5 } }] }],
  estimated_duration_min: 10,
};

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>{ui}</NextIntlClientProvider>
);

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SessionLogger first-run hints', () => {
  it('shows the autosave hint when showAutosaveHint is true', () => {
    render(wrap(<SessionLogger planItemId="x" planned={planned} onSubmit={() => {}} showAutosaveHint />));
    expect(screen.getByText(messages.Today.autosaveHint)).toBeInTheDocument();
  });

  it('hides the autosave hint by default', () => {
    render(wrap(<SessionLogger planItemId="x" planned={planned} onSubmit={() => {}} />));
    expect(screen.queryByText(messages.Today.autosaveHint)).not.toBeInTheDocument();
  });

  it('shows the close-day hint when showCloseDayHint is true', () => {
    render(wrap(<SessionLogger planItemId="x" planned={planned} onSubmit={() => {}} showCloseDayHint />));
    expect(screen.getByText(messages.Today.closeDayHint)).toBeInTheDocument();
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm test tests/ui/today/SessionLogger.test.tsx`
Expected: FAIL — props not accepted; hints not rendered.

- [ ] **Step 4: Add the props + render the hints in `src/ui/today/SessionLogger.tsx`**

Add to the props destructure and type:

```tsx
  showAutosaveHint = false,
  showCloseDayHint = false,
}: {
  // ...existing prop types unchanged...
  showAutosaveHint?: boolean;
  showCloseDayHint?: boolean;
}) {
```

Render the autosave hint near the top of the returned JSX — right after the opening `<div className="flex flex-col gap-4">` (before the duration line):

```tsx
      {showAutosaveHint && <p className="text-xs text-neutral-500 self-start">{t('autosaveHint')}</p>}
```

Render the close-day hint immediately above the `<CloseDayBanner ... />`:

```tsx
      {showCloseDayHint && <p className="text-xs text-neutral-500">{t('closeDayHint')}</p>}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm test tests/ui/today/SessionLogger.test.tsx`
Expected: PASS (3 tests).

- [ ] **Step 6: Thread the two booleans through the today stack**

- `src/ui/today/PlanItemCard.tsx`: add `showAutosaveHint?: boolean; showCloseDayHint?: boolean;` to props; forward into the `<SessionLogger ... />` in the `!readOnly` planned branch:
  ```tsx
          showAutosaveHint={showAutosaveHint}
          showCloseDayHint={showCloseDayHint}
  ```
- `src/ui/today/TodayList.tsx`: add the same two props; forward into each `<PlanItemCard ... />`:
  ```tsx
          showAutosaveHint={showAutosaveHint}
          showCloseDayHint={showCloseDayHint}
  ```
- `src/ui/today/TodayClient.tsx`: add the same two props; forward into the `<TodayList ... />` in the cascade's else-branch.
- `src/app/(app)/today/page.tsx`: compute and pass them. `requireOnboarded()` returns the user — confirm it exposes `userId` (it returns `{ selectedGoalId }` today; if `userId` isn't returned, get it via the existing auth/session source in the file, e.g. the same call `requireOnboarded` wraps). Then:
  ```tsx
  const [hasLogged, hasClosed] = await Promise.all([
    hasEverLoggedSet(userId),
    hasEverClosedDay(userId),
  ]);
  ```
  and pass to `<TodayClient ... showAutosaveHint={!hasLogged} showCloseDayHint={!hasClosed} />`. Import `hasEverLoggedSet, hasEverClosedDay` from `@/server/db/queries`.

  > If `requireOnboarded()` does not currently return `userId`, prefer extending its return value to include it (it already loads the session) over re-deriving the session in the page — keep the change minimal and typed.

- [ ] **Step 7: Typecheck + today suite**

Run: `pnpm exec tsc --noEmit && pnpm test tests/ui/today/`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add src/app/\(app\)/today/page.tsx src/ui/today/SessionLogger.tsx src/ui/today/PlanItemCard.tsx src/ui/today/TodayList.tsx src/ui/today/TodayClient.tsx messages/pl.json tests/ui/today/SessionLogger.test.tsx
git commit -m "$(cat <<'EOF'
ui: one-time autosave + close-day hints on /today (behavior-gated)

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 9: Allow the dev seed route to future-date a plan item

The Nadchodzące e2e needs a future-dated plan item; the existing seed route clamps to the past (`Math.max(0, daysAgo)`). Add an opt-in future date. Dev-only route (gated by `AUTH_DEV_LOGIN`).

**Files:**
- Modify: `src/app/api/dev/seed-plan-item/route.ts`

- [ ] **Step 1: Read `src/app/api/dev/seed-plan-item/route.ts`**

Note how it builds the planned date from `daysAgo` (clamped `Math.max(0, …)`) and seeds the `Heavy Pull (mock)` planned payload for the user's active/selected goal.

- [ ] **Step 2: Add an optional `daysAhead` body param**

Accept `daysAhead?: number` (validate like the existing `daysAgo`). When provided, set the planned date to `today + daysAhead` (a future date), bypassing the past-only clamp; keep all existing behavior (payload, goal attachment) unchanged. Keep the existing `daysAgo` path intact for the comeback tests. Example shape (adapt to the file's actual date construction):

```ts
// today + daysAhead (future), used by the upcoming-view e2e. Falls back to the existing
// past-dated daysAgo behavior when not provided.
const offsetDays = typeof body.daysAhead === 'number' ? body.daysAhead : -Math.max(0, body.daysAgo ?? 0);
// then: plannedDate = addDays(todayLocalIso(), offsetDays)  // reuse the file's date helper
```

- [ ] **Step 3: Typecheck**

Run: `pnpm exec tsc --noEmit`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/app/api/dev/seed-plan-item/route.ts
git commit -m "$(cat <<'EOF'
test: let dev seed-plan-item future-date an item (for the upcoming-view e2e)

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 10: e2e — Nadchodzące landing

Drive a fresh user with a goal + a future training day (no item today) and assert the read-only Nadchodzące preview replaces the dead-end empty state.

**Files:**
- Modify: `e2e/walkthrough.spec.ts` (add one test; reuse `devLogin`, `chatSendButton` helpers and the `/api/dev/seed-goal` + `/api/dev/seed-plan-item` idioms)

- [ ] **Step 1: Add the test**

```ts
  test('today: empty today with a future training day shows the read-only Nadchodzące preview', async ({ page }) => {
    await devLogin(page, 'upcoming');

    // Profile + active goal but NO item today (requireOnboarded needs profile+goal).
    const seedGoal = await page.request.post('/api/dev/seed-goal', {
      data: { profileNotes: 'e2e upcoming' },
    });
    expect(seedGoal.ok()).toBeTruthy();

    // A training day 3 days out (future-dated via the Task 9 param).
    const seedItem = await page.request.post('/api/dev/seed-plan-item', {
      data: { daysAhead: 3 },
    });
    expect(seedItem.ok()).toBeTruthy();

    await page.goto('/today');

    // The Nadchodzące banner (relative "za 3 dni" is deterministic; weekday is not asserted).
    await expect(page.getByText(/Najbliższy trening: .+ · za 3 dni/)).toBeVisible();
    // The seeded session renders read-only…
    await expect(page.getByText('Heavy Pull (mock)')).toBeVisible();
    // …with no logger (no "+ notatka") and no close action.
    await expect(page.getByRole('button', { name: 'Zamknij dzień' })).toHaveCount(0);
    // The dead-end empty-CTA must be absent.
    await expect(page.getByRole('link', { name: 'Zapytaj trenera o dziś' })).toHaveCount(0);
  });
```

(If `/api/dev/seed-goal` doesn't accept `profileNotes`, match the call shape used by the existing `today: an empty day shows an actionable CTA` test.)

- [ ] **Step 2: Run the e2e**

Run: `pnpm test:e2e -- -g "Nadchodzące"`
Expected: PASS. (First run may cold-compile — rerun once before investigating, per CLAUDE.md.)

- [ ] **Step 3: Commit**

```bash
git add e2e/walkthrough.spec.ts
git commit -m "$(cat <<'EOF'
test: e2e for the /today Nadchodzące preview (empty today + future training)

Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

### Task 11: Full gate + code review

- [ ] **Step 1: Run the full unit + type + lint gate**

Run: `pnpm exec tsc --noEmit && pnpm test && pnpm lint`
Expected: all PASS.

- [ ] **Step 2: Run e2e**

Run: `pnpm test:e2e`
Expected: PASS (rerun a single flaky run once before treating it as a defect).

- [ ] **Step 3: Code review**

Run `/code-review` on the branch diff (medium effort). Address critical/major findings; re-run until clean. For the chat-route stamping change, sanity-check the two persist paths agree.

- [ ] **Step 4: Manual smoke (the parts e2e doesn't cover)**

- `plan_ready` card: in the play stack, onboard a fresh user to the point a first plan is created; confirm the "Twój plan jest gotowy / Zobacz plan" card appears under the coach's reply and jumps to `/today` (landing on Dziś or Nadchodzące).
- Send-on-tap chip: fresh chat → tap a goal chip → it sends without extra typing.
- Autosave/close-day hints: a fresh user's first loggable day shows both muted hints; after logging a set / closing a day, they're gone on next load.

---

## Self-Review (completed by plan author)

**Spec coverage:**
- A (plan-ready card): Tasks 6 (union+card) + 7 (stamp both paths + negative prompt). ✓
- B (/today adaptive landing): Tasks 1 (date helper) + 2 (`getNextTrainingDay`) + 3 (UpcomingView) + 4 (cascade wiring) + 10 (e2e). ✓
- C (chips send on tap): Task 5. ✓
- D (autosave hint) + E (close-day hint): Task 8 (+ `hasEverLoggedSet`/`hasEverClosedDay` in Task 2). ✓
- Data model "none": confirmed — no migration tasks. ✓
- i18n in `messages/pl.json`: Tasks 3, 6, 8. ✓

**Placeholder scan:** Task 9 (dev seed route) and the `requireOnboarded`-returns-`userId` note in Task 8 require reading a file before editing, but each specifies the exact change and fallback — no hand-waved logic. Acceptable.

**Type consistency:** `PlanItemReadonlyRow` used in UpcomingView (Task 3), TodayClient (Task 4), and page (Task 4) — same shape (id/type/status/planned/actual). `cta` union extended identically in all 6 sites (Task 6). `showAutosaveHint`/`showCloseDayHint` named identically across SessionLogger/PlanItemCard/TodayList/TodayClient/page (Task 8). `countPlanItems`/`getNextTrainingDay`/`hasEverLoggedSet`/`hasEverClosedDay` signatures consistent between Task 2 (def) and Tasks 4/7/8 (use). ✓
