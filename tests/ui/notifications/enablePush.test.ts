import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { enablePush } from '@/ui/notifications/enablePush';

// jsdom lacks the Push APIs and a touch userAgent, so each test stubs exactly the
// globals the enable flow probes: navigator.serviceWorker, PushManager, Notification,
// matchMedia, and fetch. The base64url VAPID key is decoded via atob (present in jsdom).

const VAPID = 'BIt_fakeKeyForTests';

function stubSupported(opts: {
  permission?: NotificationPermission;
  fetchOk?: boolean;
  userAgent?: string;
  standalone?: boolean;
  maxTouchPoints?: number;
}) {
  const {
    permission = 'granted',
    fetchOk = true,
    userAgent = 'Mozilla/5.0',
    standalone = false,
    maxTouchPoints = 0,
  } = opts;

  const subscriptionJson = {
    endpoint: 'https://push.example/abc',
    expirationTime: null,
    keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
  };
  const subscribe = vi.fn().mockResolvedValue({ toJSON: () => subscriptionJson });
  const requestPermission = vi.fn().mockResolvedValue(permission);
  const fetchMock = vi.fn().mockResolvedValue({ ok: fetchOk });

  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { ready: Promise.resolve({ pushManager: { subscribe } }) },
  });
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: userAgent });
  Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: maxTouchPoints });
  vi.stubGlobal('PushManager', function PushManager() {});
  vi.stubGlobal('Notification', { requestPermission });
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: standalone }));
  vi.stubGlobal('fetch', fetchMock);

  return { subscribe, requestPermission, fetchMock, subscriptionJson };
}

describe('enablePush', () => {
  beforeEach(() => {
    // ensure no leftover serviceWorker from a previous test changes feature detection
    delete (navigator as unknown as Record<string, unknown>).serviceWorker;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete (navigator as unknown as Record<string, unknown>).serviceWorker;
  });

  it("returns 'unsupported' when the push APIs are missing", async () => {
    // No serviceWorker / PushManager / Notification stubbed.
    vi.stubGlobal('PushManager', undefined);
    vi.stubGlobal('Notification', undefined);
    expect(await enablePush(VAPID)).toBe('unsupported');
  });

  it("returns 'needs_ios_install' on iOS Safari not in standalone", async () => {
    stubSupported({
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
      standalone: false,
    });
    expect(await enablePush(VAPID)).toBe('needs_ios_install');
  });

  // FIX 5: iPadOS 13+ in desktop mode reports a Macintosh UA with maxTouchPoints > 1. That device
  // still needs the home-screen install before web push works, so it must be detected as iOS.
  it("returns 'needs_ios_install' on iPadOS desktop-mode (Macintosh UA + touch)", async () => {
    stubSupported({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
      maxTouchPoints: 5,
      standalone: false,
    });
    expect(await enablePush(VAPID)).toBe('needs_ios_install');
  });

  it("returns 'denied' when permission is denied", async () => {
    const { requestPermission } = stubSupported({ permission: 'denied' });
    expect(await enablePush(VAPID)).toBe('denied');
    expect(requestPermission).toHaveBeenCalledTimes(1);
  });

  it("returns 'granted' and POSTs the subscription to /api/push/subscribe on success", async () => {
    const { fetchMock, subscriptionJson } = stubSupported({ permission: 'granted', fetchOk: true });
    expect(await enablePush(VAPID)).toBe('granted');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/push/subscribe');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'content-type': 'application/json' });
    expect(JSON.parse(init.body)).toEqual(subscriptionJson);
  });

  it("returns 'error' when the subscribe POST fails", async () => {
    stubSupported({ permission: 'granted', fetchOk: false });
    expect(await enablePush(VAPID)).toBe('error');
  });
});
