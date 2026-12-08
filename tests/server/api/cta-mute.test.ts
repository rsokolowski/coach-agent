import { describe, it, expect, vi, beforeEach } from 'vitest';

const { authMock, muteNotifyPromptMock } = vi.hoisted(() => ({
  authMock: vi.fn(),
  muteNotifyPromptMock: vi.fn(),
}));

vi.mock('@/server/auth', () => ({ auth: (...a: unknown[]) => authMock(...a) }));
vi.mock('@/server/db/queries', () => ({
  muteNotifyPrompt: (...a: unknown[]) => muteNotifyPromptMock(...a),
}));

import { POST } from '@/app/api/cta/mute/route';
import { __resetRateLimit } from '@/server/ratelimit';

function req(body: unknown): Request {
  return new Request('http://test.local/api/cta/mute', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  __resetRateLimit();
  authMock.mockReset();
  muteNotifyPromptMock.mockReset().mockResolvedValue(undefined);
  authMock.mockResolvedValue({ user: { id: 'u1' } });
});

describe('POST /api/cta/mute', () => {
  it('mutes the notifications prompt for the session user', async () => {
    const res = await POST(req({ kind: 'enable_notifications' }));
    expect(res.status).toBe(200);
    expect(muteNotifyPromptMock).toHaveBeenCalledTimes(1);
    const [userId, at] = muteNotifyPromptMock.mock.calls[0]!;
    expect(userId).toBe('u1');
    expect(at).toBeInstanceOf(Date);
  });

  it('rejects install_pwa: install has no server-side mute', async () => {
    const res = await POST(req({ kind: 'install_pwa' }));
    expect(res.status).toBe(400);
    expect(muteNotifyPromptMock).not.toHaveBeenCalled();
  });

  it('401 without a session', async () => {
    authMock.mockResolvedValue(null);
    const res = await POST(req({ kind: 'enable_notifications' }));
    expect(res.status).toBe(401);
    expect(muteNotifyPromptMock).not.toHaveBeenCalled();
  });

  it('429 on the 31st in-window call (30/min per user)', async () => {
    for (let i = 0; i < 30; i++) {
      expect((await POST(req({ kind: 'enable_notifications' }))).status).toBe(200);
    }
    const res = await POST(req({ kind: 'enable_notifications' }));
    expect(res.status).toBe(429);
    expect((await res.json()).code).toBe('rate_limited');
    expect(muteNotifyPromptMock).toHaveBeenCalledTimes(30);
  });

  it('rate limits per user: a second user is unaffected', async () => {
    for (let i = 0; i < 30; i++) await POST(req({ kind: 'enable_notifications' }));
    expect((await POST(req({ kind: 'enable_notifications' }))).status).toBe(429);
    authMock.mockResolvedValue({ user: { id: 'u2' } });
    expect((await POST(req({ kind: 'enable_notifications' }))).status).toBe(200);
  });
});
