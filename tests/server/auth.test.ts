import { describe, it, expect, vi, beforeEach } from 'vitest';

const isEmailAllowedMock = vi.fn();
vi.mock('@/server/allowlist', () => ({
  isEmailAllowed: (...args: unknown[]) => isEmailAllowedMock(...args),
}));

// auth.ts constructs NextAuth with the Drizzle adapter; stub the DB client and the
// NextAuth factory so importing sessionGuard doesn't spin up real infrastructure.
vi.mock('@/server/db/client', () => ({ db: {} }));
vi.mock('next-auth', () => ({
  default: () => ({ handlers: {}, auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }),
}));
vi.mock('next-auth/providers/google', () => ({ default: () => ({}) }));
vi.mock('@auth/drizzle-adapter', () => ({ DrizzleAdapter: () => ({}) }));

import { sessionGuard } from '@/server/auth';
import type { Session } from 'next-auth';

const SESSION = { user: { email: 'x@example.com' }, expires: '2099-01-01' } as Session;

beforeEach(() => {
  isEmailAllowedMock.mockReset();
});

describe('sessionGuard', () => {
  it('returns the session unchanged when the email is still allowed', async () => {
    isEmailAllowedMock.mockResolvedValue(true);
    const out = await sessionGuard(SESSION, 'x@example.com');
    expect(out).toBe(SESSION);
    expect(isEmailAllowedMock).toHaveBeenCalledWith('x@example.com');
  });

  it('returns null (no session) when the email is no longer allowed', async () => {
    isEmailAllowedMock.mockResolvedValue(false);
    const out = await sessionGuard(SESSION, 'kicked@example.com');
    expect(out).toBeNull();
  });

  it('returns null for a missing email', async () => {
    isEmailAllowedMock.mockResolvedValue(false);
    expect(await sessionGuard(SESSION, null)).toBeNull();
    expect(await sessionGuard(SESSION, undefined)).toBeNull();
  });
});
