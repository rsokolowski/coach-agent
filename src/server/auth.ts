import NextAuth from 'next-auth';
import Google from 'next-auth/providers/google';
import { DrizzleAdapter } from '@auth/drizzle-adapter';
import { db } from '@/server/db/client';
import { accounts, sessions, users, verificationTokens } from '@/server/db/schema';
import { isEmailAllowed } from '@/server/allowlist';
import type { Session } from 'next-auth';

// Extracted so the revocation logic is unit-testable without constructing NextAuth
// (which would pull in the Drizzle adapter + DB client). Returns the session unchanged
// when the user is still allowed, or `null` to signal "no session" — which @auth/core's
// session action serializes straight into the response body (response.body = sessionPayload).
//
// IMPORTANT — this `null` is honored on only ONE of the two read paths, by design:
//   1. The /api/auth/session HTTP route (exported `handlers`) calls Auth() with the raw
//      config, so this callback's `null` becomes the response body → revoked clients
//      polling /api/auth/session correctly see no session.
//   2. The `auth(handler)` middleware wrapper (and `auth()` in RSCs) routes through
//      next-auth/lib/index.js `getSession`, which re-wraps this callback as
//      `(await callbacks.session(...)) ?? { ...session, expires }`. The `??` substitutes
//      a fresh session when we return `null`, so `req.auth` stays TRUTHY for a revoked
//      user in middleware. That is intentional: the middleware's own allowlist re-check
//      (src/middleware.ts) needs a populated `req.auth` to identify and delete the
//      revoked user's session rows. Do NOT "simplify" the middleware branch away on the
//      assumption that `req.auth` is null for revoked users — it is not. (next-auth
//      5.0.0-beta.31 / @auth/core 0.41.2; verified in lib/index.js:22-32.)
export async function sessionGuard(
  session: Session,
  email: string | null | undefined,
): Promise<Session | null> {
  if (!(await isEmailAllowed(email))) return null;
  return session;
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  adapter: DrizzleAdapter(db, {
    usersTable: users,
    accountsTable: accounts,
    sessionsTable: sessions,
    verificationTokensTable: verificationTokens,
  }),
  providers: [
    Google({
      clientId: process.env.AUTH_GOOGLE_ID,
      clientSecret: process.env.AUTH_GOOGLE_SECRET,
    }),
  ],
  session: { strategy: 'database' },
  // error: '/login' so an AccessDenied signIn rejection lands on our branded
  // page (?error=AccessDenied) instead of /api/auth/error.
  pages: { signIn: '/login', error: '/login' },
  trustHost: true,
  callbacks: {
    async signIn({ user }) {
      return isEmailAllowed(user.email);
    },
    // /api/auth/* is excluded from the middleware (NextAuth owns those routes), so a
    // revoked-but-still-cookied client polling /api/auth/session would otherwise keep
    // getting a valid session JSON. Re-check the allowlist here; returning null strips
    // the response body to `null` (the "no session" payload — see @auth/core's session
    // action: response.body = sessionPayload). The cast is needed because the callback's
    // declared return type is Session | DefaultSession; runtime accepts null.
    async session({ session, user }) {
      return (await sessionGuard(session, user.email)) as Session;
    },
  },
});
