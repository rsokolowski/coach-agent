import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { auth } from '@/server/auth';
import { db } from '@/server/db/client';
import { sessions } from '@/server/db/schema';
import { isEmailAllowed } from '@/server/allowlist';
import { log } from '@/server/log';

const SESSION_COOKIES = ['authjs.session-token', '__Secure-authjs.session-token'];

export default auth(async (req) => {
  const { pathname } = req.nextUrl;
  const isLoginPage = pathname === '/login';
  // `/` (the public landing) and `/login` are reachable without auth. So are the legal
  // disclosures (/privacy, /sub-processors): a logged-out visitor — and a user mid-consent
  // on /terms — must be able to read them, so they can't sit behind the auth/terms gate.
  const isPublicPath =
    pathname === '/' ||
    isLoginPage ||
    pathname === '/privacy' ||
    pathname === '/sub-processors';

  // Revocation enforcement: database sessions live ~30 days, so a logged-in user
  // whose email left the allowlist must be kicked. Do this before the auth-gate
  // branches below so the kicked request is unauthenticated next time around.
  if (req.auth && !(await isEmailAllowed(req.auth.user?.email))) {
    const res = isLoginPage
      ? NextResponse.next()
      : NextResponse.redirect(new URL('/login?error=AccessDenied', req.nextUrl.origin));
    // Revoke ALL of this user's sessions (every device), not just the one this cookie
    // carries — keying off the cookie name alone misses other logins and drifts if
    // NextAuth renames its cookie. The id is on the database-strategy session already.
    const userId = req.auth.user?.id;
    if (typeof userId === 'string' && userId.length > 0) {
      try {
        await db.delete(sessions).where(eq(sessions.userId, userId));
      } catch (err) {
        // Best-effort: middleware must never 500 over session cleanup.
        log.warn({ err }, 'failed to delete revoked session rows');
      }
    }
    for (const name of SESSION_COOKIES) {
      // __Secure- prefixed cookies are only deleted if the Set-Cookie carries
      // Secure (RFC 6265bis prefix rules); a bare delete() omits it and browsers ignore it.
      res.cookies.delete({ name, path: '/', secure: name.startsWith('__Secure-') });
    }
    return res;
  }

  const isLoggedIn = !!req.auth;
  if (!isLoggedIn && !isPublicPath) {
    const loginUrl = new URL('/login', req.nextUrl.origin);
    return NextResponse.redirect(loginUrl);
  }
  if (isLoggedIn && isLoginPage) {
    return NextResponse.redirect(new URL('/chat', req.nextUrl.origin));
  }
  return NextResponse.next();
});

export const config = {
  // Drizzle / pg pull Node-only modules (node:util/types etc.), so the middleware
  // can't run on the Edge runtime. Stable since Next 15.4.
  runtime: 'nodejs',
  // api/auth: NextAuth handlers run themselves. api/dev: dev-only bypass route that
  // CREATES the session a user wouldn't otherwise have; gating it would defeat its purpose.
  // api/health: cookieless DB-ping for Docker healthchecks/monitors; a redirect to /login
  // would make busybox wget follow it and report a false-healthy 200.
  // landing/: public marketing assets (e.g. the form-check photo) shown to logged-out
  // visitors; gating them would 307 the <img> to /login and break the landing.
  // icon.png / apple-icon.png: App Router metadata icon routes; like favicon.ico they
  // must load on the unauthenticated /login screen, so they're not gated.
  // opengraph-image.png: the og:image metadata route. Link-preview scrapers
  // (WhatsApp/Messenger/Slack) fetch it without cookies; gated, they'd get a 307 to
  // /login and render no card image.
  // manifest.webmanifest / sw.js / icons/: PWA install assets. The browser fetches the
  // manifest, service worker, and icons from any page (incl. logged-out /login); a 307 to
  // /login would break service-worker registration and the install prompt, so leave them open.
  // Dots are escaped and exact files anchored with `(?:/|$)` (like the api/* entries) so the
  // exclusion can't over-match a future sibling route (e.g. /sw.jsonp must still be gated).
  // The api/* exclusions are anchored with `(?:/|$)` so only the exact segments are
  // excluded — a future /api/healthcheck or /api/devtools must still inherit the gate,
  // not silently bypass it on a shared prefix.
  // api/clips: the upload POST ONLY (anchored with `$`, so /api/clips/<id> playback/delete
  // stays gated). A ~100 MB video upload must bypass the Next 16 proxy's request-body buffer
  // (default ~10 MB, applied only to middleware-matched routes — it would otherwise truncate
  // the multipart body and 400 the upload). The route self-authenticates via auth() and
  // re-runs the allowlist-revocation check in-handler, so dropping the gate here is safe.
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|icon.png|apple-icon.png|opengraph-image\\.png(?:/|$)|manifest\\.webmanifest(?:/|$)|sw\\.js(?:/|$)|icons/|api/(?:auth|dev|health)(?:/|$)|api/clips$|landing/).*)',
  ],
};
