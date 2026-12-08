'use client';

import { useEffect } from 'react';
// Side-effect import: evaluating this module from the root layout installs the
// beforeinstallprompt capture as soon as the client bundle hydrates (see installPrompt.ts).
import '@/ui/pwa/installPrompt';

// Registering the (no-op) service worker is what unlocks Chrome's install prompt
// (beforeinstallprompt). It does no caching — see public/sw.js. Rendered once in the
// root layout so registration covers the whole origin.
export function ServiceWorkerRegister() {
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    // Registration is best-effort: the app is fully usable without install support.
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }, []);
  return null;
}
