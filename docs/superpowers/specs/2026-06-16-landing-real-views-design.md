# Landing page: real app views — design

**Date:** 2026-06-16
**Status:** approved (brainstorming) → ready for implementation plan

## Goal

Replace the hand-recreated HTML approximations on the public landing page with the app's **real presentational components**, fed hardcoded Polish **seed fixtures**, so the landing shows true-to-life app views that stay in sync with the app automatically.

## Background / problem

The current landing (`src/ui/landing/`) draws app screens as bespoke HTML fragments (`Renders.tsx`). They convey the right functionality but visibly differ from the real app, and they drift as the app evolves. Every main app tab already uses a clean split: the **page** (server component) does `auth()` + DB work, then passes plain serializable data as props to a **presentational component** that contains no auth/DB logic. Those components can therefore be reused on the unauthenticated `/` route with seed data instead of a real session.

## Approach

**Live real components fed seed fixtures**, rendered inside the existing landing chrome (`PhoneFrame` / `AppScreen`). No DB, no auth, no session — fixtures are plain serializable data passed as props, exactly as the real pages do.

The real app palette (dark neutral + sky/emerald/amber) shows *inside* the frames; the purple aurora remains as the surrounding marketing chrome. This is the intended look — real product shots never match their marketing background. (Confirmed with the user; iterate on palette later if undesired.)

**Rejected alternatives:**
- *Playwright screenshots of a seeded demo user* — static PNGs that silently go stale on UI changes, plus a capture pipeline to maintain. The current drift, deferred.
- *Public read-only demo mode* — more work and more auth surface; overkill for an invite-only tool.

## Component mapping

| Landing visual | Real component | Seed fixture |
|---|---|---|
| **Today** (output) | `TodayList` / `PlanItemCard`, read-only (no-op callbacks) | `PlanItemRow[]` — a day's exercises |
| **Plan** (output) | `PlanWeekGrid` (drop-in; day-drawer stays interactive) | `PlanGridItem[]` — a ~2-week window |
| **Charts** (output) | new presentational `ChartCardView` (see below) | `Point[]` — a believable progression curve |
| **Questionnaire** (feature) | real `StructuredForm` (decorative; submit is a no-op) | one seed `StructuredForm` question object |
| **In-context question** (feature) | chat `Message` bubble + inline `StructuredForm`/chips | seed assistant message + mini-form |
| **Video** (feature) | real plan-item-with-video-link treatment | seed plan item carrying `ExerciseVideoInfo` |
| **Photo** (feature) | chat `Message` photo bubble + coach reply bubble | seed image asset + two messages |

## ChartCard refactor (the only app-code change)

`ChartCard` (`src/ui/charts/ChartCard.tsx`, `'use client'`) self-fetches its datapoints from the auth-gated `/api/charts/[id]/data` route in a `useEffect`, so it cannot render unauthenticated.

Extract a presentational **`ChartCardView({ name, points })`** that does only the Recharts drawing. `ChartCard` keeps its `useEffect` fetch and renders `ChartCardView` with the fetched points — **zero behavior change for the authenticated app**. The landing renders `ChartCardView` directly with seed points. Add a unit test for `ChartCardView`.

Data shape (unchanged): `Point = { t: string; val: number | null }`.

## Seed fixtures & localization

New module `src/ui/landing/fixtures.tsx` holds all demo data: `PlanItemRow[]`, `PlanGridItem[]`, chart `Point[]`, a `StructuredForm` question, chat `Message`-shaped objects, and `ExerciseVideoInfo`.

The Polish text inside fixtures (plan-item titles, chat messages) is **content**, not UI chrome — it stands in for DB rows. The project's localization split already keeps DB-sourced Polish content (plan-item titles, workbook, chat replies) **outside** `messages/pl.json`, so fixtures hold their Polish inline. UI chrome (nav labels, section headings, marketing copy) keeps coming from the `Landing` / `Nav` i18n namespaces via the section components, unchanged.

## Photo asset

`public/landing/form-check.jpg` — **"Man in Black Shirt Doing Pull Ups"** by RDNE Stock project.
- Source: https://www.pexels.com/photo/man-in-black-shirt-doing-pull-ups-7187909/
- Direct: https://images.pexels.com/photos/7187909/pexels-photo-7187909.jpeg
- License: **Pexels License** — free commercial & personal use, no attribution required.
- Rationale: a clothed gym pull-up — matches the flagship one-arm-pull-up goal and the "send your coach a form check" scenario; portrait orientation suits a phone chat bubble. Downsize for web on vendoring.

## Files

- **New:** `src/ui/landing/fixtures.tsx`; `public/landing/form-check.jpg`
- **Edit:** `src/ui/landing/Renders.tsx` (replace fake renderers with thin wrappers around the real components, or remove and inline in `sections.tsx`), `src/ui/landing/sections.tsx`, `src/ui/landing/AppScreen.tsx` (keep the frame chrome; swap contents)
- **Refactor (app code):** `src/ui/charts/ChartCard.tsx` → extract `ChartCardView`
- **Tests:** unit for `ChartCardView`; extend `e2e/landing.spec.ts`

## Testing

- **Unit:** `ChartCardView` renders a line given seed points, with no network fetch.
- **e2e** (`e2e/landing.spec.ts`): the unauthenticated landing renders a real plan grid, a real chart, and a structured-form question; existing hero + redirect assertions still pass.
- **Manual:** visual check of the real palette inside the purple frames.

## Risks / open implementation details (resolve in the plan)

- **Today entanglement:** `TodayList` / `PlanItemCard` carry logging fetch callbacks. Render read-only with no-op callbacks (`readOnly`, no `closeDay`). If still too entangled, render `PlanItemReadonly` / `PlanItemCard` directly. Confirm the read-only path fires no client fetches.
- **Component prop shapes:** `StructuredForm` and chat `Message` need seed data matching their exact prop types; confirm shapes when building fixtures.
- **Client islands on a server page:** the real components are `'use client'`; rendering them from the server-component landing sections is fine, but avoid accidentally importing server-only modules into fixtures.

## Out of scope

- Reskinning the real components to the purple palette (iterate later if desired).
- A seeded demo DB user; interactive / SSE chat send on the landing.
