import { describe, it, expect, vi, beforeEach } from 'vitest';

const auth = vi.fn();
const upsertPushSubscription = vi.fn();
const deletePushSubscriptionByEndpointForUser = vi.fn();

vi.mock('@/server/auth', () => ({ auth: () => auth() }));
vi.mock('@/server/db/queries', () => ({
  upsertPushSubscription: (...a: unknown[]) => upsertPushSubscription(...a),
  deletePushSubscriptionByEndpointForUser: (...a: unknown[]) =>
    deletePushSubscriptionByEndpointForUser(...a),
}));

import { __resetRateLimit } from '@/server/ratelimit';

function req(body: unknown, ua = 'jest-ua') {
  return new Request('http://localhost/api/push/subscribe', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': ua },
    body: JSON.stringify(body),
  });
}

const SUB = { endpoint: 'https://push.example/abc', keys: { p256dh: 'p', auth: 'a' } };

beforeEach(() => {
  __resetRateLimit();
  auth.mockReset();
  upsertPushSubscription.mockReset();
  deletePushSubscriptionByEndpointForUser.mockReset();
});

describe('push subscribe/unsubscribe routes', () => {
  it('subscribe rejects unauthenticated', async () => {
    auth.mockResolvedValue(null);
    const { POST } = await import('@/app/api/push/subscribe/route');
    const res = await POST(req(SUB) as never);
    expect(res.status).toBe(401);
    expect(upsertPushSubscription).not.toHaveBeenCalled();
  });

  it('subscribe rejects a bad body', async () => {
    auth.mockResolvedValue({ user: { id: 'u1' } });
    const { POST } = await import('@/app/api/push/subscribe/route');
    const res = await POST(req({ nope: true }) as never);
    expect(res.status).toBe(400);
  });

  it('subscribe upserts and returns ok', async () => {
    auth.mockResolvedValue({ user: { id: 'u1' } });
    const { POST } = await import('@/app/api/push/subscribe/route');
    const res = await POST(req(SUB) as never);
    expect(res.status).toBe(200);
    expect(upsertPushSubscription).toHaveBeenCalledWith({
      userId: 'u1',
      endpoint: SUB.endpoint,
      p256dh: 'p',
      auth: 'a',
      userAgent: 'jest-ua',
    });
  });

  it('subscribe accepts the real browser PushSubscriptionJSON (includes expirationTime)', async () => {
    auth.mockResolvedValue({ user: { id: 'u1' } });
    const { POST } = await import('@/app/api/push/subscribe/route');
    // PushSubscription.toJSON() always emits expirationTime (usually null). A .strict()
    // schema that omits it 400s the real browser payload — the bug this guards against.
    const browserSub = { endpoint: SUB.endpoint, expirationTime: null, keys: SUB.keys };
    const res = await POST(req(browserSub) as never);
    expect(res.status).toBe(200);
    expect(upsertPushSubscription).toHaveBeenCalledWith({
      userId: 'u1',
      endpoint: SUB.endpoint,
      p256dh: 'p',
      auth: 'a',
      userAgent: 'jest-ua',
    });
  });

  it('unsubscribe deletes the endpoint', async () => {
    auth.mockResolvedValue({ user: { id: 'u1' } });
    const { POST } = await import('@/app/api/push/unsubscribe/route');
    const r = new Request('http://localhost/api/push/unsubscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: SUB.endpoint }),
    });
    const res = await POST(r as never);
    expect(res.status).toBe(200);
    expect(deletePushSubscriptionByEndpointForUser).toHaveBeenCalledWith({
      userId: 'u1',
      endpoint: SUB.endpoint,
    });
  });

  it('subscribe 429s on the 11th in-window call (10/min per user)', async () => {
    auth.mockResolvedValue({ user: { id: 'u1' } });
    const { POST } = await import('@/app/api/push/subscribe/route');
    for (let i = 0; i < 10; i++) expect((await POST(req(SUB) as never)).status).toBe(200);
    const res = await POST(req(SUB) as never);
    expect(res.status).toBe(429);
    expect((await res.json()).code).toBe('rate_limited');
    expect(upsertPushSubscription).toHaveBeenCalledTimes(10);
  });

  it('subscribe rate limits per user: a second user is unaffected', async () => {
    auth.mockResolvedValue({ user: { id: 'u1' } });
    const { POST } = await import('@/app/api/push/subscribe/route');
    for (let i = 0; i < 10; i++) await POST(req(SUB) as never);
    expect((await POST(req(SUB) as never)).status).toBe(429);
    auth.mockResolvedValue({ user: { id: 'u2' } });
    expect((await POST(req(SUB) as never)).status).toBe(200);
  });

  it('unsubscribe 429s on the 11th in-window call (10/min per user)', async () => {
    auth.mockResolvedValue({ user: { id: 'u1' } });
    const { POST } = await import('@/app/api/push/unsubscribe/route');
    const unsub = () =>
      POST(
        new Request('http://localhost/api/push/unsubscribe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ endpoint: SUB.endpoint }),
        }) as never,
      );
    for (let i = 0; i < 10; i++) expect((await unsub()).status).toBe(200);
    const res = await unsub();
    expect(res.status).toBe(429);
    expect((await res.json()).code).toBe('rate_limited');
  });
});
