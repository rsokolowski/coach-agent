'use client';

import { useEffect, useRef, type ReactNode } from 'react';

// Mobile-only scroll effect for the landing's phone frames: as a frame scrolls toward
// the viewport center it grows until it (nearly) fills the screen, then shrinks again
// on the way out — a scroll-through preview of the real app. Implemented with a rAF'd
// scroll handler instead of CSS `animation-timeline: view()` so it works on every
// browser the user might open the landing on, and so the "fill the viewport" scale can
// be computed exactly. Transform-only (no layout shift); the frame gets a z-index lift
// while enlarged so it overlays the neighboring copy. Desktop (md+) and
// prefers-reduced-motion render static — the scroll listener isn't even attached there.

// Must match Tailwind's `md` breakpoint used by the landing grid: the zoom is active
// exactly iff the layout is single-column (below md), i.e. `(max-width: MD-1px)`.
const MD_BREAKPOINT = 768;
const EDGE_SCALE = 0.85;
const MAX_SCALE = 1.6;

export function ZoomOnScroll({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const mobile = window.matchMedia(`(max-width: ${MD_BREAKPOINT - 1}px)`);
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let raf = 0;
    let listening = false;
    // Resize-stable; recomputed only in measure(). offset*/inner* are layout reads (forced
    // reflow), so we keep them out of the per-scroll path.
    let fillScale = EDGE_SCALE;

    const isActive = () => mobile.matches && !reduceMotion.matches;

    const measure = () => {
      fillScale = Math.min(
        (0.94 * window.innerWidth) / el.offsetWidth,
        (0.88 * window.innerHeight) / el.offsetHeight,
        MAX_SCALE,
      );
    };

    const update = () => {
      raf = 0;
      // transform-origin is the element center, so rect.top + rect.height/2 is the
      // scale-invariant layout center (both terms come from this one rect read — the
      // scaled top and scaled height cancel about the center).
      const rect = el.getBoundingClientRect();
      const viewH = window.innerHeight;
      const center = rect.top + rect.height / 2;
      // 0 when the frame center sits at the viewport center, 1 at the viewport edges.
      const distance = Math.min(1, Math.abs(center - viewH / 2) / (viewH / 2));
      const t = 1 - distance;
      const eased = t * t * (3 - 2 * t); // smoothstep
      const scale = EDGE_SCALE + (Math.max(fillScale, EDGE_SCALE) - EDGE_SCALE) * eased;
      el.style.transform = `scale(${scale.toFixed(4)})`;
      el.style.zIndex = scale > 1.01 ? '10' : '';
    };

    const schedule = () => {
      if (raf === 0) raf = requestAnimationFrame(update);
    };

    const onResize = () => {
      measure();
      schedule();
    };

    const start = () => {
      if (listening) return;
      listening = true;
      measure();
      // Smooth target changes (a mid-page reload's hydration pop, and the URL-bar
      // innerHeight step) without lagging the rAF-chased scroll — 150ms is short enough
      // that the transition keeps chasing the per-frame target and still feels continuous.
      el.style.transition = 'transform 150ms ease-out';
      window.addEventListener('scroll', schedule, { passive: true });
      window.addEventListener('resize', onResize);
      update();
    };

    const stop = () => {
      if (!listening) return;
      listening = false;
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', onResize);
      if (raf !== 0) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      // Clear transition first so resetting the transform doesn't animate a shrink; keeps
      // the reduced-motion/desktop path from ever animating anything.
      el.style.transition = '';
      el.style.transform = '';
      el.style.zIndex = '';
    };

    const sync = () => {
      if (isActive()) start();
      else stop();
    };

    sync();
    mobile.addEventListener('change', sync);
    reduceMotion.addEventListener('change', sync);
    return () => {
      mobile.removeEventListener('change', sync);
      reduceMotion.removeEventListener('change', sync);
      stop();
    };
  }, []);

  return (
    <div ref={ref} className={`relative w-fit mx-auto ${className ?? ''}`}>
      {children}
    </div>
  );
}
