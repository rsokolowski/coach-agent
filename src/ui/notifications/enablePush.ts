// Framework-agnostic web-push enable/disable flow, shared by the /notifications settings
// page (NotificationsClient) and the in-chat "Włącz powiadomienia" card. Returns enum
// results; callers map them to UI text. Callers must pass a non-empty vapidPublicKey —
// the "not configured" (empty key) case is decided before calling.

export type EnablePushResult = 'granted' | 'denied' | 'unsupported' | 'needs_ios_install' | 'error';

export function pushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

// iOS only allows web push from a home-screen-installed PWA, so an un-installed iPhone must be
// nudged to install first.
export function needsIosInstall(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  // iPadOS 13+ in desktop mode reports a Macintosh UA with maxTouchPoints > 1 — still iOS, still
  // needs the home-screen install. Mirrors isIosSafari() / isMobileUA().
  const isIos = /iphone|ipad|ipod/i.test(ua) || (/macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
  const standalone =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as unknown as { standalone?: boolean }).standalone === true;
  return isIos && !standalone;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const arr = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return arr;
}

export async function enablePush(vapidPublicKey: string): Promise<EnablePushResult> {
  if (!pushSupported()) return 'unsupported';
  if (needsIosInstall()) return 'needs_ios_install';
  try {
    const reg = await navigator.serviceWorker.ready;
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') return 'denied';
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    });
    const res = await fetch('/api/push/subscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(sub.toJSON()),
    });
    return res.ok ? 'granted' : 'error';
  } catch {
    return 'error';
  }
}

export async function disablePush(): Promise<void> {
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      await fetch('/api/push/unsubscribe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint: sub.endpoint }),
      });
      await sub.unsubscribe();
    }
  } catch {
    /* ignore */
  }
}
