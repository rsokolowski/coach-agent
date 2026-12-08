// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/server/auth', () => ({ auth: vi.fn() }));
vi.mock('@/server/db/queries', () => ({ readUserProfile: vi.fn() }));

import { auth } from '@/server/auth';
import { readUserProfile } from '@/server/db/queries';
import { GET } from '@/app/api/profile/about/route';

beforeEach(() => {
  vi.mocked(auth).mockReset().mockResolvedValue({ user: { id: 'u1' } } as never);
  vi.mocked(readUserProfile).mockReset();
});

describe('GET /api/profile/about', () => {
  it('401 when unauthenticated', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never);
    const res = await GET();
    expect(res.status).toBe(401);
    expect(readUserProfile).not.toHaveBeenCalled();
  });

  it('returns notes, basics and updatedAt for an existing profile', async () => {
    const updatedAt = new Date('2026-06-01T10:30:00Z');
    vi.mocked(readUserProfile).mockResolvedValueOnce({
      userId: 'u1',
      data: { notes: '## Sprzęt\n- drążek', basics: { age: 34, sex: 'male', weight_kg: 78, height_cm: 182 } },
      updatedAt,
    } as never);

    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      notes: '## Sprzęt\n- drążek',
      basics: { age: 34, sex: 'male', weight_kg: 78, height_cm: 182 },
      updatedAt: updatedAt.toISOString(),
    });
    expect(readUserProfile).toHaveBeenCalledWith('u1');
  });

  it('returns empty defaults when the user has no profile row', async () => {
    vi.mocked(readUserProfile).mockResolvedValueOnce(null as never);
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ notes: '', basics: {}, updatedAt: null });
  });

  it('coerces a malformed stored payload into safe defaults', async () => {
    vi.mocked(readUserProfile).mockResolvedValueOnce({
      userId: 'u1',
      data: { notes: 123, basics: 'nope' },
      updatedAt: null,
    } as never);
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ notes: '', basics: {}, updatedAt: null });
  });
});
