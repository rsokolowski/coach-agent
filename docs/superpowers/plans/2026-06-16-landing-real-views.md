# Landing page: real app views — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the hand-recreated HTML approximations on the public landing with the app's real presentational components, fed hardcoded Polish seed fixtures.

**Architecture:** The landing's `sections.tsx` (server components) keep the `PhoneFrame`/`AppScreen` chrome but swap their contents for new `'use client'` render wrappers in `src/ui/landing/renders/`. Each wrapper imports a real app component (`PlanWeekGrid`, `TodayList`, `StructuredForm`, `Message`, `PlanItemReadonly`, and a newly-extracted `ChartLine`) plus a shared seed-fixtures module, and renders it with no DB/auth. The only app-code change is extracting `ChartLine` from `ChartCard` so the chart can draw without its auth-gated `useEffect` fetch.

**Tech Stack:** Next.js 16 App Router, React 19, Tailwind v4, Recharts, next-intl, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-06-16-landing-real-views-design.md`

---

## File structure

- `src/ui/charts/ChartLine.tsx` — **new.** `'use client'` pure Recharts line (extracted from `ChartCard`); takes `{ points }`. No fetch, no i18n.
- `src/ui/charts/ChartCard.tsx` — **modify.** Delegate the data-ready branch to `<ChartLine>`. Zero behavior change.
- `src/ui/landing/fixtures.tsx` — **new.** All seed data: today items, plan-week items, chart points, a structured form, chat messages, exercise-video map. Polish content inline (stands in for DB rows).
- `src/ui/landing/renders/` — **new dir.** One `'use client'` wrapper per landing visual: `HeroScreen`, `QuestionnaireScreen`, `ContextScreen`, `VideoScreen`, `PhotoScreen`, `TodayScreen`, `WeekScreen`, `ChartScreen`. Each composes a real component + fixtures.
- `src/ui/landing/sections.tsx` — **modify.** Import the new render wrappers instead of `Render*`; pass i18n chrome strings where still needed.
- `src/ui/landing/Renders.tsx` — **delete.** Superseded by `renders/`.
- `src/ui/landing/AppScreen.tsx` — unchanged (chrome only).
- `public/landing/form-check.jpg` — **new.** Vendored Pexels photo (see spec).
- `tests/ui/charts/ChartLine.test.tsx` — **new.** Smoke test for the extraction.
- `e2e/landing.spec.ts` — **modify.** Assert real plan grid + chart render unauth.

---

### Task 1: Extract `ChartLine` from `ChartCard`

The landing can't reuse `ChartCard` directly — it fetches `/api/charts/[id]/data` (auth-gated) in a `useEffect`. Extract the pure Recharts drawing so both the real card and the landing can render it from in-memory points.

**Files:**
- Create: `src/ui/charts/ChartLine.tsx`
- Create: `tests/ui/charts/ChartLine.test.tsx`
- Modify: `src/ui/charts/ChartCard.tsx`

- [ ] **Step 1: Write the failing test**

```tsx
// tests/ui/charts/ChartLine.test.tsx
import { render } from '@testing-library/react';
import { expect, test, beforeAll } from 'vitest';
import { ChartLine } from '@/ui/charts/ChartLine';

beforeAll(() => {
  // Recharts' ResponsiveContainer uses ResizeObserver, absent in jsdom.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

test('ChartLine renders a Recharts container from in-memory points, no fetch', () => {
  const { container } = render(
    <div style={{ width: 300, height: 200 }}>
      <ChartLine points={[
        { t: '2026-01', val: 1 },
        { t: '2026-02', val: 3 },
        { t: '2026-03', val: 5 },
      ]} />
    </div>,
  );
  expect(container.querySelector('.recharts-responsive-container')).not.toBeNull();
});
```

- [ ] **Step 2: Run it; expect FAIL (module not found)**

Run: `pnpm test -- ChartLine`
Expected: FAIL — cannot resolve `@/ui/charts/ChartLine`.

- [ ] **Step 3: Create `ChartLine`**

```tsx
// src/ui/charts/ChartLine.tsx
'use client';

import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid } from 'recharts';

export type ChartPoint = { t: string; val: number | null };

// Pure presentational chart, extracted from ChartCard so it can render from
// in-memory points (the landing) as well as fetched data (the real card).
export function ChartLine({ points }: { points: ChartPoint[] }) {
  return (
    <ResponsiveContainer width="100%" height="100%">
      <LineChart data={points}>
        <CartesianGrid strokeDasharray="3 3" stroke="rgb(38 38 38)" />
        <XAxis dataKey="t" stroke="rgb(115 115 115)" fontSize={11} />
        <YAxis stroke="rgb(115 115 115)" fontSize={11} />
        <Tooltip
          contentStyle={{ background: 'rgb(23 23 23)', border: '1px solid rgb(64 64 64)', fontSize: 12 }}
        />
        <Line type="monotone" dataKey="val" stroke="rgb(56 189 248)" strokeWidth={2} dot={{ r: 2 }} />
      </LineChart>
    </ResponsiveContainer>
  );
}
```

- [ ] **Step 4: Use it in `ChartCard`** — replace the inline `<ResponsiveContainer>…</ResponsiveContainer>` (the `data.points.length > 0` branch) with `<ChartLine points={data.points} />`, and reuse its `ChartPoint` type. Concretely:
  - add `import { ChartLine, type ChartPoint } from './ChartLine';`
  - replace local `type Point = { t: string; val: number | null };` with `type Point = ChartPoint;` (keep `ChartData` using `Point`)
  - in the render, the final branch becomes:

```tsx
        ) : (
          <ChartLine points={data.points} />
        )}
```

  Leave the `<section>`, header, askAi link, and the loading/empty/error branches exactly as they are.

- [ ] **Step 5: Run the test + typecheck**

Run: `pnpm test -- ChartLine && pnpm exec tsc --noEmit`
Expected: test PASS; tsc clean.

- [ ] **Step 6: Commit**

```bash
git add src/ui/charts/ChartLine.tsx src/ui/charts/ChartCard.tsx tests/ui/charts/ChartLine.test.tsx
git commit -m "charts: extract ChartLine for fetch-free chart rendering"
```

---

### Task 2: Seed fixtures module

One module holds every piece of demo data, typed against the real payload types so it can't drift from the components.

**Files:**
- Create: `src/ui/landing/fixtures.tsx`

- [ ] **Step 1: Create the fixtures** — typed, Polish content inline. Use the real types: `PlanItemRow` (`@/ui/today`), `PlanGridItem` (`@/ui/plan/PlanWeekGrid`), `ExerciseVideoInfo` (`@/ui/today`), `StructuredForm` (`@/server/agent/types`), `ChartPoint` (`@/ui/charts/ChartLine`), `PlannedPayload`/`ActualPayload` (`@/server/agent/shapes`). Representative shape (fill out with believable Polish content during implementation — a one-arm-pull-up program):

```tsx
// src/ui/landing/fixtures.tsx
import type { PlanItemRow } from '@/ui/today';
import type { PlanGridItem } from '@/ui/plan/PlanWeekGrid';
import type { ExerciseVideoInfo } from '@/ui/today';
import type { ChartPoint } from '@/ui/charts/ChartLine';
import type { StructuredForm } from '@/server/agent/types';
import type { PlannedPayload, ActualPayload } from '@/server/agent/shapes';

// A fixed "today" so the landing is deterministic (no Date.now()).
export const DEMO_TODAY = '2026-06-15';

const pullPlanned: PlannedPayload = {
  title: 'Podciągnięcia — siła',
  blocks: [
    {
      name: 'Seria główna',
      exercises: [
        { exercise_name: 'Podciągnięcia nachwytem', target: { sets: 4, reps: { min: 4, max: 6 }, weight_kg: 'BW', rest_sec: 180 } },
        { exercise_name: 'Negatywy jednorącz', target: { sets: 3, reps: 3, rest_sec: 180, notes: 'Schodź 5 sekund.' } },
      ],
    },
  ],
  estimated_duration_min: 45,
  coach_notes: 'Skup się na pełnym zakresie ruchu. Łopatki w dół.',
};

const pullActual: ActualPayload = {
  blocks: [
    {
      name: 'Seria główna',
      exercises: [
        { exercise_name: 'Podciągnięcia nachwytem', sets: [
          { reps: 6, weight_kg: 0 }, { reps: 5 }, { reps: 5 }, { reps: 4 },
        ] },
      ],
    },
  ],
  felt: 'good',
  duration_min: 42,
};

export const TODAY_ITEMS: PlanItemRow[] = [
  { id: 't1', type: 'strength', status: 'done', planned: pullPlanned, actual: pullActual },
  // …more done items for a clean compact checklist
];

export const WEEK_ITEMS: PlanGridItem[] = [
  { id: 'w1', plannedDate: '2026-06-15', type: 'strength', status: 'done', planned: pullPlanned, actual: pullActual },
  // …spread across the 2-week window (some done, some planned, some rest)
];

export const VIDEO_MAP: Record<string, ExerciseVideoInfo> = {
  'Podciągnięcia nachwytem': { id: 'v1', url: 'https://www.youtube.com/watch?v=eGo4IYlbE5g', demoStartSec: 0, verified: true },
};

export const CHART_NAME = 'Maks. powtórzenia — podciągnięcia';
export const CHART_POINTS: ChartPoint[] = [
  { t: '02-01', val: 5 }, { t: '03-01', val: 6 }, { t: '04-01', val: 8 },
  { t: '05-01', val: 9 }, { t: '06-01', val: 11 },
];

export const ONBOARDING_FORM: StructuredForm = {
  prompt: 'Zacznijmy od podstaw — wystarczy, że stukniesz.',
  questions: [
    { type: 'single_select', key: 'freq', question: 'Ile razy w tygodniu chcesz trenować?',
      options: [
        { value: '2', label: '2 razy' }, { value: '3', label: '3 razy' },
        { value: '4', label: '4 razy' }, { value: '5', label: '5 razy' },
      ] },
    { type: 'single_select', key: 'where', question: 'Gdzie trenujesz?',
      options: [
        { value: 'home', label: 'W domu / drążek' }, { value: 'gym', label: 'Siłownia' },
        { value: 'outdoor', label: 'Na zewnątrz' },
      ] },
  ],
};

// Chat scenes are plain shapes consumed by the real <Message> component.
export const CONTEXT_USER_MSG = 'Boli mnie nadgarstek przy podciąganiu — co robić?';
export const CONTEXT_AI_MSG =
  'Spróbuj chwytu neutralnego (dłonie do siebie) i rozgrzej nadgarstki krążeniami. Jeśli ból nie ustąpi, na tej sesji zrób negatywy zamiast pełnych powtórzeń.';

export const PHOTO_CAPTION = 'Sprawdź moją pozycję na górze 💪';
export const PHOTO_REPLY =
  'Dobra robota — broda nad drążkiem. Ściągnij łopatki bardziej w dół i unikaj bujania nogami. Zapisałem to w Twoim dzienniku.';
export const PHOTO_SRC = '/landing/form-check.jpg';
```

- [ ] **Step 2: Typecheck**

Run: `pnpm exec tsc --noEmit`
Expected: clean (fixtures satisfy the real payload types).

- [ ] **Step 3: Commit**

```bash
git add src/ui/landing/fixtures.tsx
git commit -m "landing: add seed fixtures for real-component renders"
```

---

### Task 3: Render wrappers (`src/ui/landing/renders/`)

Each wrapper is a `'use client'` component composing one real app component with the fixtures. They isolate the client boundary so `sections.tsx` stays server.

**Files:**
- Create: `src/ui/landing/renders/index.ts` (re-exports) and one file per screen, or a single `screens.tsx` — implementer's choice; keep each component focused.

- [ ] **Step 1: Output screens.**
  - `TodayScreen` → `<TodayList items={TODAY_ITEMS} readOnly />` (all-done items render as a compact collapsed checklist; `readOnly` fires no client fetch).
  - `WeekScreen` → `<PlanWeekGrid today={DEMO_TODAY} weeks={2} weeksBefore={0} items={WEEK_ITEMS} videos={VIDEO_MAP} />`.
  - `ChartScreen` → the real card chrome (exact `ChartCard` classes) wrapping `<ChartLine points={CHART_POINTS} />`:

```tsx
'use client';
import { ChartLine } from '@/ui/charts/ChartLine';
import { CHART_NAME, CHART_POINTS } from '../fixtures';
export function ChartScreen() {
  return (
    <section className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-3 flex flex-col gap-2">
      <header className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{CHART_NAME}</h2>
      </header>
      <div className="h-48 w-full"><ChartLine points={CHART_POINTS} /></div>
    </section>
  );
}
```

- [ ] **Step 2: Feature screens.**
  - `QuestionnaireScreen` → `<StructuredForm form={ONBOARDING_FORM} onSubmit={() => {}} />` (decorative; tapping radios is harmless local state, submit is a no-op).
  - `ContextScreen` → real chat bubbles: `<Message role="user" text={CONTEXT_USER_MSG} />` + `<Message role="assistant" text={CONTEXT_AI_MSG} />`.
  - `VideoScreen` → `<PlanItemReadonly item={{ id, type:'strength', status:'planned', planned: pullPlanned }} videos={VIDEO_MAP} />` (exercise names render as real video links with the Play icon).
  - `PhotoScreen` → real assistant `<Message role="assistant" text={PHOTO_REPLY} />` plus a faithful static user photo bubble (mirrors `Message`'s user bubble + `PhotoGrid` single-photo markup) using `PHOTO_SRC`:

```tsx
'use client';
import { Message } from '@/ui/chat/Message';
import { PHOTO_CAPTION, PHOTO_REPLY, PHOTO_SRC } from '../fixtures';
export function PhotoScreen() {
  return (
    <>
      <div className="flex justify-end">
        <div className="rounded-2xl px-3 py-2 text-sm max-w-[80%] bg-neutral-800">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={PHOTO_SRC} alt="Forma podciągnięcia" className="mb-1 rounded-lg object-cover max-h-60" />
          {PHOTO_CAPTION}
        </div>
      </div>
      <Message role="assistant" text={PHOTO_REPLY} />
    </>
  );
}
```

  - `HeroScreen` → coach greeting + the onboarding form: `<Message role="assistant" text="…" />` + `<StructuredForm form={ONBOARDING_FORM} onSubmit={() => {}} />` (or just the form — keep the hero light).

- [ ] **Step 3: Typecheck + lint**

Run: `pnpm exec tsc --noEmit && pnpm lint`
Expected: clean.

- [ ] **Step 4: Commit**

```bash
git add src/ui/landing/renders/
git commit -m "landing: real-component render wrappers fed by fixtures"
```

---

### Task 4: Wire `sections.tsx`, delete the fakes

**Files:**
- Modify: `src/ui/landing/sections.tsx`
- Delete: `src/ui/landing/Renders.tsx`

- [ ] **Step 1:** In `sections.tsx`, replace each `Render*` usage inside `AppScreen`/cards with the matching new screen wrapper (`HeroScreen`, `QuestionnaireScreen`, `ContextScreen`, `VideoScreen`, `PhotoScreen`, `TodayScreen`, `WeekScreen`, `ChartScreen`). Drop the now-unused `t('feat*Lead/Q/Exercise/…')` and `t('outputs*Item*')` demo-content props (the chrome strings — section titles, feature titles/bodies, nav labels — stay). Keep `activeTab` values as-is.
- [ ] **Step 2:** Delete `src/ui/landing/Renders.tsx`.
- [ ] **Step 3:** Remove from `messages/pl.json` only the `Landing` keys that are now dead (demo content moved into fixtures), keeping all chrome keys. Verify nothing else references them: `grep -rn "feat.*Lead\|outputsPlanItem" src/`.
- [ ] **Step 4: Typecheck + build**

Run: `pnpm exec tsc --noEmit && pnpm build`
Expected: clean build (no missing-i18n-key or unused-import errors).

- [ ] **Step 5: Commit**

```bash
git add src/ui/landing/sections.tsx messages/pl.json
git rm src/ui/landing/Renders.tsx
git commit -m "landing: render real app views in the marketing sections"
```

---

### Task 5: Vendor the photo asset

**Files:**
- Create: `public/landing/form-check.jpg`

- [ ] **Step 1: Download + downsize** (Pexels License — free, no attribution):

```bash
mkdir -p public/landing
curl -sSL "https://images.pexels.com/photos/7187909/pexels-photo-7187909.jpeg?auto=compress&cs=tinysrgb&w=900" -o public/landing/form-check.jpg
file public/landing/form-check.jpg   # expect: JPEG image data
```

- [ ] **Step 2: Commit**

```bash
git add public/landing/form-check.jpg
git commit -m "landing: add form-check demo photo (Pexels License)"
```

---

### Task 6: e2e coverage + full gate

**Files:**
- Modify: `e2e/landing.spec.ts`

- [ ] **Step 1:** Extend the logged-out test to assert real views render unauth. Add to the existing first test, after the hero assertions:

```ts
  // Real app components render with seed data (not the old hand-drawn HTML).
  await expect(page.getByText('Maks. powtórzenia — podciągnięcia')).toBeVisible(); // real chart card title
  await expect(page.getByText('Podciągnięcia nachwytem').first()).toBeVisible();    // real plan/today content
```

- [ ] **Step 2: Run the unit suite + e2e landing spec**

Run: `pnpm test && pnpm exec tsc --noEmit`
Then: `pnpm test:e2e landing` (and `pnpm test:e2e walkthrough` — the public-landing walkthrough test must still pass).
Expected: all green.

- [ ] **Step 3: Commit**

```bash
git add e2e/landing.spec.ts
git commit -m "test: assert real app views render on the public landing"
```

---

## Self-review

- **Spec coverage:** component mapping (Tasks 3), ChartCard refactor (Task 1), fixtures + i18n boundary (Task 2/4), photo asset (Task 5), tests (Tasks 1, 6). ✓
- **Auth-gated edges handled:** chart fetch → `ChartLine` (Task 1); photo `/api/photos` → static bubble (Task 3 `PhotoScreen`). ✓
- **Client boundary:** all real components are hooks-bearing; wrappers are `'use client'`, sections stay server. ✓
- **Determinism:** `DEMO_TODAY` constant, no `Date.now()`. ✓
- **Out of scope (unchanged):** palette reskin, demo DB user, interactive chat send.
