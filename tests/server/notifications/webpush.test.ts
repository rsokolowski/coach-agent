import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { testConfig } from '../../helpers/config';

const sendNotification = vi.fn();
const setVapidDetails = vi.fn();
vi.mock('web-push', () => ({
  default: {
    sendNotification: (...a: unknown[]) => sendNotification(...a),
    setVapidDetails: (...a: unknown[]) => setVapidDetails(...a),
  },
}));
vi.mock('@/server/log', () => ({ log: { warn: vi.fn(), error: vi.fn() } }));

const PAYLOAD = { title: 't', body: 'b', url: '/today', tag: 'x' };
const TARGET = { endpoint: 'https://push.example/abc', p256dh: 'p', auth: 'a' };

// Public key + subject come from config; the private key stays a secret in env.
const VALID_PUSH = { vapidPublicKey: 'pub', vapidSubject: 'mailto:a@b.c' };

// webpush.ts caches "configured"; resetModules() gives each test a fresh instance.
// The config override must be re-applied on the same (freshly-imported) config module.
async function setPushConfig(push: Record<string, unknown>): Promise<void> {
  const { __setConfigForTests } = await import('@/server/config');
  __setConfigForTests(testConfig({ push }));
}

beforeEach(async () => {
  vi.resetModules();
  sendNotification.mockReset();
  setVapidDetails.mockReset();
  process.env.VAPID_PRIVATE_KEY = 'priv';
  await setPushConfig(VALID_PUSH);
});

afterEach(async () => {
  const { __setConfigForTests } = await import('@/server/config');
  __setConfigForTests(null);
  delete process.env.VAPID_PRIVATE_KEY;
});

it('getVapidPublicKey returns the config value', async () => {
  const { getVapidPublicKey } = await import('@/server/notifications/webpush');
  expect(getVapidPublicKey()).toBe('pub');
});

it('vapidConfigured is false when the private key (env secret) is blank', async () => {
  process.env.VAPID_PRIVATE_KEY = '   ';
  const { vapidConfigured } = await import('@/server/notifications/webpush');
  expect(vapidConfigured()).toBe(false);
});

it('vapidConfigured is false when the config public key is null', async () => {
  await setPushConfig({ vapidPublicKey: null, vapidSubject: 'mailto:a@b.c' });
  const { vapidConfigured } = await import('@/server/notifications/webpush');
  expect(vapidConfigured()).toBe(false);
});

it('sendPush returns ok on success', async () => {
  sendNotification.mockResolvedValue(undefined);
  const { sendPush } = await import('@/server/notifications/webpush');
  expect(await sendPush(TARGET, PAYLOAD)).toBe('ok');
  expect(setVapidDetails).toHaveBeenCalledOnce();
  expect(setVapidDetails).toHaveBeenCalledWith('mailto:a@b.c', 'pub', 'priv');
});

it('sendPush returns gone on 410', async () => {
  sendNotification.mockRejectedValue(Object.assign(new Error('gone'), { statusCode: 410 }));
  const { sendPush } = await import('@/server/notifications/webpush');
  expect(await sendPush(TARGET, PAYLOAD)).toBe('gone');
});

it('sendPush returns error on other failures', async () => {
  sendNotification.mockRejectedValue(Object.assign(new Error('boom'), { statusCode: 500 }));
  const { sendPush } = await import('@/server/notifications/webpush');
  expect(await sendPush(TARGET, PAYLOAD)).toBe('error');
});

it('sendPush returns error when VAPID is unconfigured', async () => {
  await setPushConfig({ vapidPublicKey: null });
  const { sendPush } = await import('@/server/notifications/webpush');
  expect(await sendPush(TARGET, PAYLOAD)).toBe('error');
  expect(sendNotification).not.toHaveBeenCalled();
});
