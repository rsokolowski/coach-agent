'use client';

import { useSyncExternalStore } from 'react';

const subscribe = () => () => {};

// SSR-safe client flag: the server snapshot is false, so the first (hydration) render matches
// the server HTML, then useSyncExternalStore re-renders with true on the client. Lets a
// component read client-only APIs (navigator, localStorage, matchMedia) during render without
// a hydration mismatch and without setState-in-effect.
export function useIsClient(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
}
