import { describe, it, expect, vi, beforeEach } from 'vitest';

// `auth((handler) => ...)` from next-auth normally wires the session in; here we make it
// a pass-through that hands the wrapped handler straight back so we can invoke it with a
// hand-built request. This is the real middleware logic under test, not a stand-in.
vi.mock('@/server/auth', () => ({
  auth: (handler: unknown) => handler,
}));

const isEmailAllowedMock = vi.fn();
vi.mock('@/server/allowlist', () => ({
  isEmailAllowed: (...args: unknown[]) => isEmailAllowedMock(...args),
}));

const deleteWhereMock = vi.fn();
// Revocation deletes all of a user's sessions by userId: db.delete(sessions).where(
//   eq(sessions.userId, req.auth.user.id)). Only the db client needs mocking; the real
// schema module is side-effect-free.
vi.mock('@/server/db/client', () => ({
  db: { delete: () => ({ where: (...args: unknown[]) => deleteWhereMock(...args) }) },
}));

vi.mock('@/server/log', () => ({ log: { warn: vi.fn(), error: vi.fn() } }));

import middleware, { config } from '@/middleware';

const ORIGIN = 'https://app.example.com';

function makeReq(opts: {
  pathname: string;
  auth?: { user?: { id?: string | null; email?: string | null } } | null;
  cookies?: Record<string, string>;
}) {
  const cookieStore = opts.cookies ?? {};
  return {
    auth: opts.auth ?? null,
    nextUrl: { pathname: opts.pathname, origin: ORIGIN },
    cookies: {
      get: (name: string) => (name in cookieStore ? { value: cookieStore[name] } : undefined),
    },
  };
}

// middleware is typed as next-auth's wrapped handler; call through `unknown` since our
// mock makes it the bare async (req) => Response function.
const run = (req: unknown) => (middleware as unknown as (r: unknown) => Promise<Response>)(req);

beforeEach(() => {
  isEmailAllowedMock.mockReset();
  deleteWhereMock.mockReset().mockResolvedValue(undefined);
});

describe('middleware allowlist revocation', () => {
  it('redirects a revoked logged-in user to /login?error=AccessDenied and clears both cookies', async () => {
    isEmailAllowedMock.mockResolvedValue(false);
    const req = makeReq({
      pathname: '/chat',
      auth: { user: { id: 'u-kicked', email: 'kicked@example.com' } },
      cookies: {
        'authjs.session-token': 'tok-a',
        '__Secure-authjs.session-token': 'tok-b',
      },
    });

    const res = await run(req);

    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(`${ORIGIN}/login?error=AccessDenied`);
    // One delete by userId (all the user's sessions), not one per cookie.
    expect(deleteWhereMock).toHaveBeenCalledTimes(1);

    const setCookies = res.headers.getSetCookie();
    const joined = setCookies.join('\n');
    expect(joined).toContain('authjs.session-token=');
    expect(joined).toContain('__Secure-authjs.session-token=');
    // The __Secure- deletion must carry Secure or the browser ignores it.
    const secureLine = setCookies.find((c) => c.startsWith('__Secure-authjs.session-token='));
    expect(secureLine).toMatch(/;\s*Secure(;|$)/i);
  });

  it('revokes all the user sessions and clears both cookies even when only one is present', async () => {
    isEmailAllowedMock.mockResolvedValue(false);
    const req = makeReq({
      pathname: '/chat',
      auth: { user: { id: 'u-kicked', email: 'kicked@example.com' } },
      cookies: { 'authjs.session-token': 'tok-a' },
    });

    const res = await run(req);
    // One delete by userId regardless of how many cookies the browser carried.
    expect(deleteWhereMock).toHaveBeenCalledTimes(1);
    // Both cookie names are cleared for client hygiene (independent of presence).
    const joined = res.headers.getSetCookie().join('\n');
    expect(joined).toContain('authjs.session-token=');
    expect(joined).toContain('__Secure-authjs.session-token=');
  });

  it('still clears cookies but skips the DB delete when the revoked user has no id', async () => {
    isEmailAllowedMock.mockResolvedValue(false);
    const req = makeReq({
      pathname: '/chat',
      auth: { user: { id: null, email: 'kicked@example.com' } },
      cookies: { 'authjs.session-token': 'tok-a' },
    });

    const res = await run(req);
    expect(res.status).toBe(307);
    expect(deleteWhereMock).not.toHaveBeenCalled();
    expect(res.headers.getSetCookie().join('\n')).toContain('authjs.session-token=');
  });

  it('does not redirect a revoked user already on /login (no loop)', async () => {
    isEmailAllowedMock.mockResolvedValue(false);
    const req = makeReq({
      pathname: '/login',
      auth: { user: { id: 'u-kicked', email: 'kicked@example.com' } },
      cookies: { 'authjs.session-token': 'tok-a' },
    });

    const res = await run(req);
    // NextResponse.next() carries no redirect Location.
    expect(res.headers.get('location')).toBeNull();
    expect(res.status).toBe(200);
  });

  it('still returns the redirect when session deletion throws (no 500)', async () => {
    isEmailAllowedMock.mockResolvedValue(false);
    deleteWhereMock.mockRejectedValue(new Error('db down'));
    const req = makeReq({
      pathname: '/chat',
      auth: { user: { id: 'u-kicked', email: 'kicked@example.com' } },
      cookies: { 'authjs.session-token': 'tok-a' },
    });

    const res = await run(req);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(`${ORIGIN}/login?error=AccessDenied`);
  });
});

describe('middleware auth gate (allowed users)', () => {
  it('redirects an unauthenticated request to /login', async () => {
    const req = makeReq({ pathname: '/chat', auth: null });
    const res = await run(req);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(`${ORIGIN}/login`);
    expect(isEmailAllowedMock).not.toHaveBeenCalled();
  });

  it('redirects an authenticated allowed user away from /login to /chat', async () => {
    isEmailAllowedMock.mockResolvedValue(true);
    const req = makeReq({
      pathname: '/login',
      auth: { user: { email: 'ok@example.com' } },
    });
    const res = await run(req);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(`${ORIGIN}/chat`);
    expect(deleteWhereMock).not.toHaveBeenCalled();
  });

  it('passes an authenticated allowed user through to the app', async () => {
    isEmailAllowedMock.mockResolvedValue(true);
    const req = makeReq({
      pathname: '/chat',
      auth: { user: { email: 'ok@example.com' } },
    });
    const res = await run(req);
    expect(res.headers.get('location')).toBeNull();
    expect(res.status).toBe(200);
  });
});

describe('middleware matcher (which paths the gate runs on)', () => {
  // Approximation: Next compiles the matcher through path-to-regexp (adding an optional
  // _next/data prefix + a transport-suffix group), not a bare `^…$`. Anchoring the source
  // pattern is close enough to assert which path shapes are gated vs excluded below.
  const re = new RegExp(`^${config.matcher[0]}$`);
  const gated = (pathname: string) => re.test(pathname);

  it('gates normal app and API routes', () => {
    expect(gated('/chat')).toBe(true);
    expect(gated('/today')).toBe(true);
    expect(gated('/api/chat')).toBe(true);
    expect(gated('/api/photos/abc')).toBe(true);
  });

  it('excludes the intended infra routes and their subpaths', () => {
    expect(gated('/api/auth/session')).toBe(false);
    expect(gated('/api/dev/login')).toBe(false);
    expect(gated('/api/health')).toBe(false);
    expect(gated('/landing/photo.jpg')).toBe(false);
    expect(gated('/_next/static/chunk.js')).toBe(false);
  });

  it('excludes the PWA install assets (a 307 to /login would break install)', () => {
    expect(gated('/manifest.webmanifest')).toBe(false);
    expect(gated('/sw.js')).toBe(false);
    expect(gated('/icons/icon-192.png')).toBe(false);
    expect(gated('/icons/icon-512-maskable.png')).toBe(false);
    // The metadata icon routes were already open; keep asserting it.
    expect(gated('/icon.png')).toBe(false);
    expect(gated('/apple-icon.png')).toBe(false);
  });

  it('excludes the OG image (link-preview scrapers are unauthenticated)', () => {
    expect(gated('/opengraph-image.png')).toBe(false);
    // Exact-name anchoring: a sibling route sharing the prefix stays gated.
    expect(gated('/opengraph-image.pngx')).toBe(true);
  });

  it('does NOT let the PWA exclusions over-match a sibling route', () => {
    // Escaped dots + (?:/|$) anchoring keep the exclusion to the exact asset names: a future
    // /sw.jsonp, /swXjs, or /manifest.webmanifest-backup must still inherit the gate.
    expect(gated('/sw.jsonp')).toBe(true);
    expect(gated('/swXjs')).toBe(true);
    expect(gated('/manifest.webmanifest-backup')).toBe(true);
    // `icons/` is start-anchored: a route merely containing it deeper stays gated.
    expect(gated('/api/icons/data')).toBe(true);
    // (?:/|$) does also exclude subpaths under the exact names, like the api/* entries — but
    // no /sw.js/* route exists, so that's harmless, not a sibling-route bypass.
  });

  it('does NOT silently exclude sibling routes that merely share a prefix', () => {
    // A future /api/healthcheck etc. must still inherit the auth gate, not bypass it.
    expect(gated('/api/healthcheck')).toBe(true);
    expect(gated('/api/devtools')).toBe(true);
    expect(gated('/api/authz')).toBe(true);
  });
});
