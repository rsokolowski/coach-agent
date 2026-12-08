# /today focused scroll (B2) — implementation plan

Spec: `docs/superpowers/specs/2026-07-12-today-focus-scroll-design.md` (read it first).
Branch: `worktree-usability-tweaks` (this worktree).

## Global Constraints

- Effect active ONLY when `window.matchMedia` exists AND `(max-width: 767px)` matches
  AND `(prefers-reduced-motion: reduce)` does NOT match. Inactive ⇒ zero behavior
  change: no root styles, no listeners, no transforms (jsdom has no `matchMedia`;
  existing tests must keep passing untouched except where a task says otherwise).
- Focus math (exact values): `t = min(d / (viewHeight * 0.7), 1)` where `d` is the
  distance between the unit's vertical center and the visible band's center;
  `scale = 1 - t * 0.10`; `opacity = 1 - t * 0.6`. Visible band = window minus
  `HEADER_PX = 48` (sticky header, `h-12`) at the top and `NAV_PX = 64` (fixed bottom
  nav) at the bottom.
- Snap: `scroll-snap-type: y proximity` + `scroll-padding-top: 48px` /
  `scroll-padding-bottom: 64px` set imperatively on `document.documentElement` while
  active; units carry `scroll-snap-align: center`. ALL root styles restored on
  deactivation/unmount, and unit transforms/opacity cleared.
- Keyboard: `focusin` targeting a node inside any registered unit forces that unit to
  `t = 0` and sets root `scroll-snap-type` to `none`; the matching `focusout` restores
  both. Transitions: `transform .18s ease-out, opacity .18s ease-out`;
  `transform-origin: center`; opacity-only dimming (never `pointer-events`).
- Imperative pattern per `src/ui/landing/ZoomOnScroll.tsx`: one rAF-throttled
  scroll/resize listener writing `el.style` directly; no per-frame React state.
- No new dependencies, no DB/API/i18n changes, no `'use client'` violations
  (`src/ui/**` is already client). Project style: `@/...` imports, comments only for
  non-obvious *why*, no emoji, commit prefixes (`ui:`, `test:`).
- Tests: no real DB/LLM; mock at module boundaries. Run targeted vitest suites per
  task; the controller runs the full gates at the end.

## Task 1: FocusScroll primitives (`src/ui/today/FocusScroll.tsx` + unit tests)

Create `src/ui/today/FocusScroll.tsx` exporting exactly:

```tsx
// Pure: rects in, visual params out. Exported for tests.
export function computeFocus(
  unitTop: number,
  unitHeight: number,
  viewTop: number,     // top of visible band (px, viewport coords)
  viewHeight: number,  // height of visible band
): { scale: number; opacity: number };

export function FocusScrollProvider({ children }: { children: React.ReactNode }): JSX.Element;

export function FocusUnit({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}): JSX.Element;
```

Behavior:

- `FocusScrollProvider` holds a registry (React context) of unit elements. On mount it
  evaluates the two media queries (Global Constraints) and subscribes to their
  `change` events; while active it applies the root snap styles and attaches ONE
  passive scroll + resize listener (rAF-throttled) that, for each registered unit,
  computes `computeFocus(rect.top, rect.height, HEADER_PX, innerHeight - HEADER_PX - NAV_PX)`
  and writes `transform: scale(...)` / `opacity`. It also listens for
  `focusin`/`focusout` on `document` implementing the keyboard suspension. Deactivation
  (media change, unmount) restores root styles and clears unit inline transform/opacity.
  Re-run the frame on registry changes so late-mounted units get styled without a scroll.
- `FocusUnit` renders a `<div>` with `scroll-snap-align: center` (inline style or
  Tailwind `snap-center`), the transition/transform-origin styles, merged `className`,
  and registers/unregisters its DOM node with the provider via `useEffect`.
- Without a surrounding provider, `FocusUnit` renders children in a plain styled div
  and does nothing else (context default = no-op registry) — `SessionReadonly` &
  friends must be able to import nothing new.

Tests in `tests/ui/today/FocusScroll.test.tsx` (new), TDD:

1. `computeFocus`: centered unit ⇒ `{scale: 1, opacity: 1}`; far unit (d ≥ 0.7·viewHeight)
   ⇒ `{scale: 0.9, opacity: 0.4}` (allow float tolerance); mid-distance monotonicity.
2. No `matchMedia` (bare jsdom) ⇒ provider renders children, sets NO root styles,
   attaches no transforms.
3. Mocked `matchMedia` (max-width matches, reduced-motion not): root gets
   `scroll-snap-type: y proximity` + scroll paddings on mount, all cleared on unmount.
4. With mocked rects (`getBoundingClientRect`) and a mocked rAF (run-immediately),
   dispatching a `scroll` event styles a registered unit (transform + opacity set;
   off-center unit dimmed, centered unit ≈ full).
5. `focusin` on an input inside a unit ⇒ root `scroll-snap-type` becomes `none` and
   that unit's scale/opacity forced to 1; `focusout` restores `y proximity`.
6. Reduced-motion mocked to match ⇒ inactive (as test 2).

Commit: `ui: add FocusScroll primitives for /today focused scroll`.

## Task 2: wire SessionLogger into FocusUnits

Edit `src/ui/today/SessionLogger.tsx` ONLY (plus its test file):

- Wrap the returned tree in `<FocusScrollProvider>`.
- Wrap in individual `<FocusUnit>`: (1) the coach-note div, (2) the warmup
  `GuidanceCard`, (3) EACH exercise card div (the `rounded-lg border ...` div inside
  `b.exercises.map`), (4) the cooldown `GuidanceCard`, (5) ONE tail unit containing the
  mood/duration row + session-notes `Textarea` + close-day hint + `CloseDayBanner`.
- NOT units (unchanged, outside any `FocusUnit`): autosave hint, estimated-duration
  line, block `<h2>` headings.
- Keep the existing root `div.flex.flex-col.gap-4` layout — `FocusUnit` divs must not
  change spacing (they become the flex children; move per-card classes onto or inside
  them as needed, preserving the rendered look).
- No logic changes: state, autosave, submit, reveal/notes behavior untouched.

Tests: extend `tests/ui/today/SessionLogger.test.tsx` minimally — existing tests must
pass unchanged (provider is inert in jsdom); add one test asserting the logger renders
inside a `FocusScrollProvider` and that an exercise card is wrapped in a snap-align
unit (e.g. query by style/attribute on the wrapper). Also run the other today-suites
(`tests/ui/today/`) to catch selector breakage (e.g. `PlanItemCard.test.tsx`,
`TodayList.test.tsx`).

Commit: `ui: focused scroll on /today session logger (focus/dim + proximity snap)`.

## Task 3: e2e smoke (`e2e/today-focus-scroll.spec.ts`)

New Playwright spec, following `e2e/multi-goal.spec.ts` patterns:

- Test A (mobile): `devLogin(page, 'focus-scroll')`; POST `/api/dev/seed-goal`
  `{ name: 'Cel e2e', status: 'active' }`; POST `/api/dev/seed-plan-item` `{}`;
  `page.setViewportSize({ width: 390, height: 844 })` BEFORE `goto('/today')`.
  Assert: computed `scroll-snap-type` on `html` contains `proximity`; the exercise
  card for `podciąganie` sits inside a wrapper with `scroll-snap-align: center`;
  after `page.mouse.wheel(0, 600)` (or `window.scrollTo`) + a short settle, at least
  one unit has inline `opacity` < 1 while another is ≈ 1 (read `el.style`).
  Also: focus a set input (`getByPlaceholder` / first spinbutton) ⇒ `html` computed
  `scroll-snap-type` becomes `none`.
- Test B (desktop): same seed, default viewport ⇒ `html` has NO proximity snap and
  units carry no inline transform after scrolling.
- Reuse `chatSendButton`/`devLogin` helpers from `e2e/helpers.ts`; unique user labels.
- Run it via `pnpm test:e2e -- today-focus-scroll` (the isolated harness); if the
  harness only supports full runs, run the single spec with
  `pnpm exec playwright test today-focus-scroll` against the harness per README of
  `scripts/e2e.ts` — otherwise full `pnpm test:e2e` is acceptable.

Commit: `test: e2e smoke for /today focused scroll`.

## Final verification (controller)

`pnpm test`, `pnpm exec tsc --noEmit`, `pnpm lint`, `pnpm test:e2e`, then final
whole-branch review and a real-phone feel check on the dev stack.
