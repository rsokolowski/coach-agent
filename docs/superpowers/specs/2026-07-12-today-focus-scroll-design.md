# /today focused scroll ("B2") — design

Date: 2026-07-12. Status: approved (brainstormed interactively with phone-frame demos;
user picked model B2 = focus/dim + gentle proximity snap over mandatory snap, sticky
stack, and stepper alternatives).

## Problem

The `/today` session view is one long scroll of dense exercise cards with inputs. On a
phone it is hard to focus on the exercise you are actually performing — several cards
compete on screen at once. Goal: a scroll experience where the current exercise is
visually singled out, like the landing page's zoom-on-scroll effect.

## Interaction spec

- Document scrolling stays free (no pager, no mandatory snap).
- `scroll-snap-type: y proximity` on the document root while the effect is active:
  releasing a scroll near a unit softly settles it into the *visible* center — the band
  between the sticky header and the bottom nav, handled via `scroll-margin` on units.
  Stopping far from any boundary leaves the scroll untouched.
- Every unit is scaled and dimmed proportionally to its center's distance from the
  visible center: scale 1 → 0.90, opacity 1 → 0.4, ~180ms ease-out transitions.
  Dimmed units remain fully interactive (opacity only; no pointer-events change).
- Units: coach note, warmup card, each exercise card, cooldown card, and ONE combined
  tail unit (mood picker + duration + session notes + close-day hint + Zamknij dzień
  banner). Block headings ("Główna praca") are not units: always full brightness,
  never snap targets, flowing between units.
- Active only when BOTH: viewport width < 768px AND `prefers-reduced-motion` is not
  `reduce`. Desktop and reduced-motion users keep today's plain scroll (no transforms,
  no snap, no listeners).

## Keyboard safety

On `focusin` inside a unit: that unit is forced fully lit (t = 0) and snap is suspended
(`scroll-snap-type: none` on the root) until the matching `focusout`. This prevents the
proximity snap from fighting the browser's scroll-into-view when the mobile keyboard
opens on a set input.

## Architecture

- New `src/ui/today/FocusScroll.tsx`:
  - `FocusScrollProvider` — rendered by `SessionLogger` around its content. Gates on
    `matchMedia('(max-width: 767px)')` + `(prefers-reduced-motion: no-preference)`;
    while active, sets `scrollSnapType` on `document.documentElement` (restores on
    unmount / media change) and runs ONE rAF-throttled window scroll/resize handler
    that writes `transform`/`opacity` directly to registered unit elements — the same
    imperative, render-free pattern as `src/ui/landing/ZoomOnScroll.tsx`.
  - `FocusUnit` — wrapper that registers its DOM node with the provider (context) and
    carries `scroll-snap-align: center` + `scroll-margin` for the header/nav offsets.
  - The scale/opacity math is an exported pure function (rects in, `{scale, opacity}`
    out) so tests cover it without layout.
- `SessionLogger` wraps its sections in `FocusUnit`. No state, autosave, or submit
  logic changes. Rest timer, ask-coach sheet, and video toggles are untouched inside
  the cards.
- No new dependencies. No DB, API, or i18n changes.

## Scope

Live logging only (`SessionLogger`). Read-only closed days (`SessionReadonly`), the
`UpcomingView` preview, and all other tabs keep plain scroll. `DaySummaryCard` and
banners above the logger are unaffected (never dimmed).

## Testing

- Unit tests: pure focus-math function; provider wiring (root snap style set/restored
  on mount/unmount, matchMedia gate off ⇒ no transforms, focusin/focusout suspension)
  with mocked rects/matchMedia in jsdom.
- e2e (mobile-sized viewport): smoke that the logger still renders and logs, root
  `scroll-snap-type` is applied, and units carry transforms after a scroll.
- Final verification of the *feel* on a real phone against the dev stack.
