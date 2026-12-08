import { recoverStuckJobs, recoverStuckPending } from '@/server/db/queries';
import { pendingMaxMs, RECOVERY_STALE_MS } from '@/server/jobs/constants';
import { log } from '@/server/log';

// One recovery pass, run on the runner tick (and at boot). Two independent sweeps:
//  1. recoverStuckJobs   — reset stale-`running` jobs (dead worker) back to pending (Md7).
//  2. recoverStuckPending — FAIL serialized turns orphaned in `pending` past pendingMaxMs(),
//     so a dead runner thread can't lock the composer / the unique index forever (Md5).
// They are independent (allSettled), so a transient failure in one doesn't skip the other;
// the running-reset's rejection still propagates to safeTick's guard after both have run.
export async function runRecoverySweep(maxAgeMs = RECOVERY_STALE_MS): Promise<number> {
  const [stuckRes, pendingRes] = await Promise.allSettled([
    recoverStuckJobs(maxAgeMs),
    recoverStuckPending(pendingMaxMs()),
  ]);

  if (pendingRes.status === 'fulfilled') {
    if (pendingRes.value > 0) log.warn({ failed: pendingRes.value }, 'pending watchdog failed stuck pending turns');
  } else {
    log.error({ err: pendingRes.reason }, 'pending watchdog sweep failed');
  }

  if (stuckRes.status === 'rejected') throw stuckRes.reason;
  if (stuckRes.value > 0) log.info({ recovered: stuckRes.value }, 'job recovery swept stuck jobs');
  return stuckRes.value;
}
