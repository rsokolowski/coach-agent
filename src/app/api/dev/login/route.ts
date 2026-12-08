// Dev-only bypass for Google OAuth. Creates a real user + session row and sets the same
// session cookie Auth.js would set after a normal OAuth flow. Gated by auth.devLogin=true
// so production (which doesn't set the var) responds 404 and the endpoint is invisible.
//
// Usage:
//   GET /api/dev/login              → logs in as test@example.com, redirects to /chat
//   GET /api/dev/login?email=x@y    → logs in as x@y
//
// Intended for Playwright e2e tests and manual smoke checks. Do not deploy with the env flag set.

import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/server/db/client';
import { users, sessions } from '@/server/db/schema';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { getConfig } from '@/server/config';

export const runtime = 'nodejs';

const SESSION_COOKIE = 'authjs.session-token';
const SESSION_DAYS = 30;

export async function GET(req: NextRequest) {
  // Hard-stop in production regardless of the flag: this route forges a session for any
  // email, bypassing Google OAuth + the allowlist. Belt-and-suspenders against env drift
  // (the prod config also pins auth.devLogin=false).
  if (process.env.NODE_ENV === 'production' || !getConfig().auth.devLogin) {
    return new NextResponse('Not found', { status: 404 });
  }

  const email = (req.nextUrl.searchParams.get('email') ?? 'test@example.com').toLowerCase();

  let user = (await db.select().from(users).where(eq(users.email, email)).limit(1))[0];
  if (!user) {
    const inserted = await db
      .insert(users)
      .values({ email, name: 'Dev User' })
      .returning();
    user = inserted[0];
  }
  if (!user) {
    return new NextResponse('failed to create user', { status: 500 });
  }

  const token = randomUUID();
  const expires = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);
  await db.insert(sessions).values({ sessionToken: token, userId: user.id, expires });

  // Honor the Host header rather than req.nextUrl.origin: Next normalizes
  // nextUrl to the server's internal origin, which points at the wrong host
  // port when the dev container is mapped to a non-default port (e.g. a
  // worktree stack on 3100:3000).
  const host = req.headers.get('host') ?? req.nextUrl.host;
  const res = NextResponse.redirect(new URL('/chat', `${req.nextUrl.protocol}//${host}`));
  res.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    expires,
    path: '/',
  });
  return res;
}
