// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/server/auth', () => ({ auth: vi.fn() }));
vi.mock('@/server/admin', () => ({ isAdmin: vi.fn() }));
vi.mock('@/server/llm/killswitch', () => ({ setKillSwitch: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));
vi.mock('@/server/log', () => ({ log: { warn: vi.fn() } }));

import { auth } from '@/server/auth';
import { isAdmin } from '@/server/admin';
import { setKillSwitch } from '@/server/llm/killswitch';
import { revalidatePath } from 'next/cache';
import { setLlmKillSwitch } from '@/app/admin/system/actions';

beforeEach(() => vi.clearAllMocks());

describe('setLlmKillSwitch admin action', () => {
  it('rejects a non-admin (notFound) and never touches the switch', async () => {
    vi.mocked(auth).mockResolvedValue({ user: { email: 'nope@example.test' } } as never);
    vi.mocked(isAdmin).mockReturnValue(false);

    await expect(setLlmKillSwitch(true)).rejects.toThrow('NEXT_NOT_FOUND');
    expect(setKillSwitch).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('lets an admin toggle on and off, revalidating each time', async () => {
    vi.mocked(auth).mockResolvedValue({ user: { email: 'admin@example.test' } } as never);
    vi.mocked(isAdmin).mockReturnValue(true);

    await setLlmKillSwitch(true);
    expect(setKillSwitch).toHaveBeenCalledWith(true);
    expect(revalidatePath).toHaveBeenCalledWith('/admin/system');

    await setLlmKillSwitch(false);
    expect(setKillSwitch).toHaveBeenLastCalledWith(false);
  });
});
