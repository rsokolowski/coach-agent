// Minimal service worker. It exists only to satisfy Chrome's PWA install criteria,
// which require a registered service worker with a fetch handler before the install
// prompt (beforeinstallprompt) will fire. We intentionally do NO caching: the app is
// live and LLM/SSE-backed, so there is nothing useful to serve offline, and a stale
// cache would do more harm than good.
// See docs/superpowers/specs/2026-06-19-pwa-installable-design.md.

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// Chrome's install criteria require a registered service worker with a fetch handler; a no-op
// handler (one that never calls respondWith) is the minimal form that satisfies them, and it
// lets every request fall through to the network exactly as without a SW. We deliberately do
// NOT add respondWith(fetch(...)) here — that would intercept SSE/streaming and POST bodies
// for no benefit. The real-device install check is the acceptance test for this assumption.
self.addEventListener('fetch', () => {});

// --- Web Push (missed-report nag). See docs/superpowers/specs/2026-06-20-missed-report-push-nag-design.md ---
// Payload shape (set by src/server/notifications/webpush.ts): { title, body, url, tag }.
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const title = data.title || 'Fitness AI';
  const options = {
    body: data.body || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    // tag = missedDate:kind, so the morning follow-up replaces the evening ping
    // instead of stacking a second card.
    tag: data.tag || 'fitness-ai',
    data: { url: data.url || '/today' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/today';
  event.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of all) {
        // Focus an already-open app window if we have one.
        if ('focus' in client) {
          await client.focus();
          if ('navigate' in client) await client.navigate(url).catch(() => {});
          return;
        }
      }
      await self.clients.openWindow(url);
    })(),
  );
});
