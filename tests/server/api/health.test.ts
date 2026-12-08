import { describe, it, expect, vi, beforeEach } from 'vitest';

const { executeMock } = vi.hoisted(() => ({ executeMock: vi.fn() }));

vi.mock('@/server/db/client', () => ({
  db: { execute: (...a: unknown[]) => executeMock(...a) },
}));

import { GET } from '@/app/api/health/route';

beforeEach(() => {
  executeMock.mockReset();
});

describe('GET /api/health', () => {
  it('returns 200 {status:ok} when the db ping succeeds', async () => {
    executeMock.mockResolvedValueOnce(undefined);
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('returns 503 {status:db_unreachable} when the db ping fails', async () => {
    executeMock.mockRejectedValueOnce(new Error('connection refused'));
    const res = await GET();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: 'db_unreachable' });
  });
});
