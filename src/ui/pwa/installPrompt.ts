'use client';

// Chrome's install event isn't in the TS DOM lib yet.
export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

// localStorage key for the user's "don't nudge me to install" choice. Shared so the in-chat
// install CtaCard reuses the exact same dismiss state the old InstallHint banner wrote.
export const INSTALL_DISMISS_KEY = 'pwa-install-hint-dismissed';

let deferred: BeforeInstallPromptEvent | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

// `beforeinstallprompt` fires once and early in page load — often before a deeply-nested
// component's effect could attach a listener. Capture it at module load instead; the root
// layout imports this (via ServiceWorkerRegister), so the listener is in place as soon as the
// client bundle hydrates. `appinstalled` clears it so the install nudge disappears afterwards.
if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // stash it; prompt() must be triggered from a user gesture later
    deferred = e as BeforeInstallPromptEvent;
    emit();
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    emit();
  });
}

// Subscribe to install-availability changes: the callback runs when the deferred prompt is
// captured (button can appear) or cleared via appinstalled / after triggering install (card
// should disappear). Returns an unsubscribe fn.
export function onInstallChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

// True once the browser has signalled installability (Android/Chromium). iOS never fires the
// event, so this stays false there.
export function hasDeferredPrompt(): boolean {
  return deferred !== null;
}

export function isStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const standaloneMedia = window.matchMedia?.('(display-mode: standalone)').matches;
  // iOS Safari exposes navigator.standalone instead of the display-mode media query.
  const iosStandalone = (navigator as unknown as { standalone?: boolean }).standalone === true;
  return Boolean(standaloneMedia) || iosStandalone;
}

// Only iOS *Safari* can add a PWA to the home screen (Chrome/Firefox/Edge on iOS can't, so
// showing them the Share steps would be wrong), and iPadOS 13+ reports a desktop Mac UA — so
// detect that via the touch-capable-Mac signal as well.
export function isIosSafari(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  const iphone = /iphone|ipod|ipad/i.test(ua);
  const ipadOs = /macintosh/i.test(ua) && navigator.maxTouchPoints > 1;
  const otherIosBrowser = /crios|fxios|edgios|opios|mercury/i.test(ua);
  return (iphone || ipadOs) && !otherIosBrowser;
}

// localStorage can throw (private mode / blocked site data); callers render in client UI, so an
// unguarded throw would crash the surrounding tree.
export function readInstallDismissed(): boolean {
  try {
    return localStorage.getItem(INSTALL_DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

export function rememberInstallDismissed(): void {
  try {
    localStorage.setItem(INSTALL_DISMISS_KEY, '1');
  } catch {
    // storage blocked — can't persist; in-memory state still hides it this session.
  }
}

// Triggers the native install dialog. The browser won't re-fire the event this session, so we
// clear the cached one afterwards, which hides the nudge.
export async function promptInstall(): Promise<void> {
  if (!deferred) return;
  const evt = deferred;
  await evt.prompt();
  await evt.userChoice.catch(() => undefined);
  deferred = null;
  emit();
}
