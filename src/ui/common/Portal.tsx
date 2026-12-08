'use client';

import { type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useIsClient } from '@/lib/useIsClient';

// Renders children into document.body, escaping ancestor containing blocks.
// The header uses backdrop-filter, which makes it the containing block for
// fixed-position descendants — overlays mounted under it must portal out to
// size against the viewport. useIsClient gives an SSR-safe client flag so we
// never touch document during SSR and avoid a hydration mismatch.
export function Portal({ children }: { children: ReactNode }) {
  const isClient = useIsClient();
  if (!isClient) return null;
  return createPortal(children, document.body);
}
