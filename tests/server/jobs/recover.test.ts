import { describe, it, expect, vi, beforeEach } from 'vitest';

const recoverMock = vi.fn();
const recoverPendingMock = vi.fn();

vi.mock('@/server/db/queries', () => ({
  recoverStuckJobs: (n?: number) => recoverMock(n),
  recoverStuckPending: (n?: number) => recoverPendingMock(n),
}));

import { runRecoverySweep } from '@/server/jobs/recover';
import { RECOVERY_STALE_MS, pendingMaxMs } from '@/server/jobs/constants';

beforeEach(() => {
  recoverMock.mockReset();
  recoverPendingMock.mockReset();
  recoverMock.mockResolvedValue(0);
  recoverPendingMock.mockResolvedValue(0);
});

describe('runRecoverySweep', () => {
  it('passes the maxAgeMs through to recoverStuckJobs', async () => {
    recoverMock.mockResolvedValueOnce(3);
    const n = await runRecoverySweep(60_000);
    expect(recoverMock).toHaveBeenCalledWith(60_000);
    expect(n).toBe(3);
  });

  it('uses RECOVERY_STALE_MS as the default staleness window', async () => {
    recoverMock.mockResolvedValueOnce(0);
    await runRecoverySweep();
    expect(recoverMock).toHaveBeenCalledWith(RECOVERY_STALE_MS);
  });

  it('also runs the pending-age watchdog with pendingMaxMs (Md5)', async () => {
    await runRecoverySweep();
    expect(recoverPendingMock).toHaveBeenCalledWith(pendingMaxMs());
  });

  it('runs the pending watchdog even when the stale-running reset throws (overlap-safe)', async () => {
    // The two sweeps are independent; a failure in one must not skip the other.
    recoverMock.mockRejectedValueOnce(new Error('boom'));
    await expect(runRecoverySweep()).rejects.toThrow();
    // Best-effort: the pending watchdog still ran (it is not gated on recoverStuckJobs).
    expect(recoverPendingMock).toHaveBeenCalledWith(pendingMaxMs());
  });
});
