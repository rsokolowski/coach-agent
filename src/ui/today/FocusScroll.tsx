'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from 'react';
import { cn } from '@/lib/utils';

// The focused-scroll primitives for /today: on phones the document scroll snaps and each
// content unit is scaled/dimmed by its distance from the visible band's center. Imperative
// (rAF-throttled, writes el.style directly) like src/ui/landing/ZoomOnScroll.tsx — no
// per-frame React state. Inactive (no matchMedia, wide viewport, or reduced-motion) means
// zero behavior change: no root styles, no listeners, no transforms.

// Visible band = window minus the sticky header and the fixed bottom nav. These are
// fallbacks for the band insets when the real elements can't be measured (jsdom,
// storybook-less renders): HEADER_PX matches the sticky header's h-12, NAV_PX is a rough
// estimate for the content-sized bottom nav. activate()/onResize prefer the measured
// heights of the real <header>/<nav> when present.
export const HEADER_PX = 48;
export const NAV_PX = 64;

// The FocusUnit's inline transition (set via the React style prop). Shared so the pin/reset
// paths restore the exact same string instead of drifting from the style object.
const FOCUS_TRANSITION = 'transform .18s ease-out, opacity .18s ease-out';

// Pure: rects in, visual params out. Exported for tests.
export function computeFocus(
  unitTop: number,
  unitHeight: number,
  viewTop: number,
  viewHeight: number,
): { scale: number; opacity: number } {
  const unitCenter = unitTop + unitHeight / 2;
  const bandCenter = viewTop + viewHeight / 2;
  const d = Math.abs(unitCenter - bandCenter);
  const t = Math.min(d / (viewHeight * 0.7), 1);
  return { scale: 1 - t * 0.1, opacity: 1 - t * 0.6 };
}

// Mutate an element's inline transform/opacity WITHOUT animating through its .18s
// transition — used by the breakpoint reset (deactivate) and the focus pin, where an
// animated tween would flash every unit or drift the browser's scroll-into-view target.
// Kill the transition, write, force a reflow to commit, then restore the exact constant
// (React set it via the style prop, so '' would clear it until the next render).
function writeWithoutTransition(el: HTMLElement, transform: string, opacity: string) {
  el.style.transition = 'none';
  el.style.transform = transform;
  el.style.opacity = opacity;
  void el.offsetHeight;
  el.style.transition = FOCUS_TRANSITION;
}

type Registry = {
  register: (el: HTMLElement) => void;
  unregister: (el: HTMLElement) => void;
};

const noopRegistry: Registry = { register: () => {}, unregister: () => {} };
const FocusContext = createContext<Registry>(noopRegistry);

export function FocusScrollProvider({ children }: { children: ReactNode }) {
  const unitsRef = useRef<Set<HTMLElement>>(new Set());
  // Set inside the effect once active; register() calls it so late-mounted units get styled
  // without waiting for a scroll. A no-op until the effect runs / while inactive.
  const scheduleRef = useRef<() => void>(() => {});
  // Set inside the effect once active; unregister() calls it so a unit that unmounts while
  // holding keyboard focus releases the focus pin and restores snap. A no-op while inactive.
  const releaseFocusRef = useRef<(el: HTMLElement) => void>(() => {});

  const register = useCallback((el: HTMLElement) => {
    unitsRef.current.add(el);
    scheduleRef.current();
  }, []);

  const unregister = useCallback((el: HTMLElement) => {
    releaseFocusRef.current(el);
    unitsRef.current.delete(el);
    el.style.transform = '';
    el.style.opacity = '';
  }, []);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const units = unitsRef.current;
    const root = document.documentElement;
    const mobile = window.matchMedia('(max-width: 767px)');
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

    let raf = 0;
    let active = false;
    // The unit holding keyboard focus: snap is suspended and this unit is pinned to t=0.
    let focusedUnit: HTMLElement | null = null;
    // Band insets, measured from the real header/nav in measure() (fallbacks otherwise).
    let topInset = HEADER_PX;
    let bottomInset = NAV_PX;

    const isActive = () => mobile.matches && !reduceMotion.matches;

    // Read the real chrome heights once (activate + resize). The app shell has a single
    // sticky <header> and a single fixed bottom <nav>; a 0/absent height falls back to the
    // constants so jsdom and chrome-less renders keep the documented band. Sets the matching
    // scroll paddings so keyboard scroll-into-view clears the same chrome.
    const measure = () => {
      const headerH = document.querySelector('header')?.getBoundingClientRect().height ?? 0;
      const navH = document.querySelector('nav')?.getBoundingClientRect().height ?? 0;
      topInset = headerH > 0 ? headerH : HEADER_PX;
      bottomInset = navH > 0 ? navH : NAV_PX;
      root.style.scrollPaddingTop = `${topInset}px`;
      root.style.scrollPaddingBottom = `${bottomInset}px`;
    };

    const findUnit = (target: Node | null): HTMLElement | null => {
      if (!target) return null;
      for (const el of units) if (el.contains(target)) return el;
      return null;
    };

    const update = () => {
      raf = 0;
      if (!active) return;
      const viewHeight = window.innerHeight - topInset - bottomInset;
      const bandCenter = topInset + viewHeight / 2;
      // Two passes: measure every unit's distance from the band center, then write styles.
      // The nearest unit is always fully lit (t=0) so at the scroll extremes and on short,
      // non-scrollable pages there is still exactly one focused unit rather than everything
      // rendering permanently dimmed. A keyboard-focused unit takes precedence as the lit one.
      const measured: Array<{ el: HTMLElement; rect: DOMRect }> = [];
      let nearest: HTMLElement | null = null;
      let nearestDist = Infinity;
      for (const el of units) {
        const rect = el.getBoundingClientRect();
        measured.push({ el, rect });
        const dist = Math.abs(rect.top + rect.height / 2 - bandCenter);
        if (dist < nearestDist) {
          nearestDist = dist;
          nearest = el;
        }
      }
      for (const { el, rect } of measured) {
        if (el === focusedUnit) {
          el.style.transform = 'scale(1)';
          el.style.opacity = '1';
          continue;
        }
        const lit = focusedUnit == null && el === nearest;
        const { scale, opacity } = lit
          ? { scale: 1, opacity: 1 }
          : computeFocus(rect.top, rect.height, topInset, viewHeight);
        el.style.transform = `scale(${scale.toFixed(4)})`;
        el.style.opacity = opacity.toFixed(3);
      }
    };

    const schedule = () => {
      if (raf === 0) raf = requestAnimationFrame(update);
    };

    const onFocusIn = (e: FocusEvent) => {
      if (!active) return;
      const unit = findUnit(e.target as Node);
      if (!unit) return;
      focusedUnit = unit;
      root.style.scrollSnapType = 'none';
      // Pin without animating: the browser scrolls the tapped input into view against the
      // final geometry, not a mid-tween scale that would drift it under the sticky header.
      writeWithoutTransition(unit, 'scale(1)', '1');
    };

    const onFocusOut = () => {
      if (!active || !focusedUnit) return;
      focusedUnit = null;
      root.style.scrollSnapType = 'y proximity';
      schedule();
    };

    // A focused unit unmounting can't fire focusout, so unregister routes through here to
    // release the pin and restore snap via the same path as a real blur.
    const releaseFocus = (el: HTMLElement) => {
      if (focusedUnit && (focusedUnit === el || el.contains(focusedUnit))) onFocusOut();
    };

    const onResize = () => {
      measure();
      schedule();
    };

    const activate = () => {
      if (active) return;
      active = true;
      focusedUnit = null;
      root.style.scrollSnapType = 'y proximity';
      measure();
      window.addEventListener('scroll', schedule, { passive: true });
      window.addEventListener('resize', onResize);
      document.addEventListener('focusin', onFocusIn);
      document.addEventListener('focusout', onFocusOut);
      update();
    };

    const deactivate = () => {
      if (!active) return;
      active = false;
      focusedUnit = null;
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
      if (raf !== 0) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      root.style.scrollSnapType = '';
      root.style.scrollPaddingTop = '';
      root.style.scrollPaddingBottom = '';
      // Clear transform/opacity without animating: a breakpoint cross (rotate to landscape)
      // must reset instantly, not tween every unit 0.9 -> 1 through the lingering transition.
      for (const el of units) writeWithoutTransition(el, '', '');
    };

    const sync = () => {
      if (isActive()) activate();
      else deactivate();
    };

    scheduleRef.current = schedule;
    releaseFocusRef.current = releaseFocus;
    sync();
    mobile.addEventListener('change', sync);
    reduceMotion.addEventListener('change', sync);
    return () => {
      mobile.removeEventListener('change', sync);
      reduceMotion.removeEventListener('change', sync);
      deactivate();
      scheduleRef.current = () => {};
      releaseFocusRef.current = () => {};
    };
  }, []);

  const value = useMemo(() => ({ register, unregister }), [register, unregister]);
  return <FocusContext.Provider value={value}>{children}</FocusContext.Provider>;
}

export function FocusUnit({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const registry = useContext(FocusContext);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    registry.register(el);
    return () => registry.unregister(el);
  }, [registry]);

  return (
    <div ref={ref} className={cn(className)} style={FOCUS_UNIT_STYLE}>
      {children}
    </div>
  );
}

const FOCUS_UNIT_STYLE = {
  scrollSnapAlign: 'center',
  transformOrigin: 'center',
  transition: FOCUS_TRANSITION,
} as const;
