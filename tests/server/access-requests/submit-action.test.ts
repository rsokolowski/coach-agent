import { describe, it, expect, vi, beforeEach } from 'vitest';

const createAccessRequestMock = vi.fn();

vi.mock('@/server/access-requests/store', () => ({
  createAccessRequest: (...args: unknown[]) => createAccessRequestMock(...args),
}));

// The action module shares a file with signInAction, which imports @/server/auth (NextAuth).
// Stub it so importing the module doesn't drag in the auth setup.
vi.mock('@/server/auth', () => ({ signIn: vi.fn() }));
vi.mock('@/server/log', () => ({ log: { warn: vi.fn(), error: vi.fn() } }));
// next/headers throws outside a request scope; the action calls headers() for the IP.
const headersMock = vi.fn(async () => new Headers({ 'cf-connecting-ip': '203.0.113.7' }));
vi.mock('next/headers', () => ({ headers: () => headersMock() }));

import { submitAccessRequest, type AccessRequestState } from '@/ui/landing/actions';
import { __resetRateLimit } from '@/server/ratelimit';

const EMPTY: AccessRequestState = { ok: false };

function form(entries: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(entries)) fd.set(k, v);
  return fd;
}

beforeEach(() => {
  __resetRateLimit();
  createAccessRequestMock.mockReset();
  createAccessRequestMock.mockResolvedValue(undefined);
});

describe('submitAccessRequest', () => {
  it('stores a valid submission and returns ok', async () => {
    const state = await submitAccessRequest(
      EMPTY,
      form({ email: ' Person@X.com ', name: ' Ola ', source: 'Twitter' }),
    );
    expect(state).toEqual({ ok: true });
    expect(createAccessRequestMock).toHaveBeenCalledWith({
      email: 'Person@X.com',
      name: 'Ola',
      source: 'Twitter',
    });
  });

  it('treats an empty optional name as null', async () => {
    await submitAccessRequest(EMPTY, form({ email: 'a@x.com', source: 'znajomy' }));
    expect(createAccessRequestMock).toHaveBeenCalledWith({
      email: 'a@x.com',
      name: null,
      source: 'znajomy',
    });
  });

  it('rejects an invalid email with a field error and does not write', async () => {
    const state = await submitAccessRequest(EMPTY, form({ email: 'not-an-email', source: 'x' }));
    expect(state.ok).toBe(false);
    expect(state.fieldErrors?.email).toBe('errEmailInvalid');
    expect(createAccessRequestMock).not.toHaveBeenCalled();
  });

  it('rejects a missing email', async () => {
    const state = await submitAccessRequest(EMPTY, form({ source: 'x' }));
    expect(state.ok).toBe(false);
    expect(state.fieldErrors?.email).toBeDefined();
    expect(createAccessRequestMock).not.toHaveBeenCalled();
  });

  it('rejects a missing source', async () => {
    const state = await submitAccessRequest(EMPTY, form({ email: 'a@x.com', source: '   ' }));
    expect(state.ok).toBe(false);
    expect(state.fieldErrors?.source).toBe('errSourceRequired');
    expect(createAccessRequestMock).not.toHaveBeenCalled();
  });

  it('rejects an over-length source', async () => {
    const state = await submitAccessRequest(
      EMPTY,
      form({ email: 'a@x.com', source: 'x'.repeat(501) }),
    );
    expect(state.ok).toBe(false);
    expect(state.fieldErrors?.source).toBe('errSourceLong');
    expect(createAccessRequestMock).not.toHaveBeenCalled();
  });

  it('rejects an over-length name', async () => {
    const state = await submitAccessRequest(
      EMPTY,
      form({ email: 'a@x.com', name: 'x'.repeat(101), source: 'x' }),
    );
    expect(state.ok).toBe(false);
    expect(state.fieldErrors?.name).toBe('errNameLong');
    expect(createAccessRequestMock).not.toHaveBeenCalled();
  });

  it('silently drops a honeypot hit (returns ok, writes nothing)', async () => {
    const state = await submitAccessRequest(
      EMPTY,
      form({ email: 'bot@x.com', source: 'spam', company: 'AcmeBot' }),
    );
    expect(state).toEqual({ ok: true });
    expect(createAccessRequestMock).not.toHaveBeenCalled();
  });

  it('returns a generic error when the store throws', async () => {
    createAccessRequestMock.mockRejectedValueOnce(new Error('db down'));
    const state = await submitAccessRequest(EMPTY, form({ email: 'a@x.com', source: 'x' }));
    expect(state.ok).toBe(false);
    expect(state.fieldErrors?.source).toBe('errGeneric');
  });

  it('rate-limits the 4th submission from the same IP within the hour', async () => {
    for (let i = 0; i < 3; i++) {
      const ok = await submitAccessRequest(EMPTY, form({ email: 'a@x.com', source: 'x' }));
      expect(ok).toEqual({ ok: true });
    }
    const limited = await submitAccessRequest(EMPTY, form({ email: 'a@x.com', source: 'x' }));
    expect(limited.ok).toBe(false);
    expect(limited.fieldErrors?.source).toBe('rateLimited');
    expect(createAccessRequestMock).toHaveBeenCalledTimes(3);
  });
});
