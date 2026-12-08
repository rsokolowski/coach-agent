import { getConfig } from '@/server/config';

// Shared timing constants for the durable-turns job runner (spec §7, §16 Md5/Md7).
// Live in their own module so queries.ts, recover.ts, and runner.ts can import them
// without forming an import cycle.

// How often a running job bumps its `heartbeat_at` via a wall-clock setInterval. This is
// timer-driven (NOT loop-driven), so a long single tool call keeps the job alive and
// recovery never mistakes a slow-but-healthy worker for a dead one (§16 Md7).
export const TURN_HEARTBEAT_MS = 15_000;

// A running job whose `heartbeat_at` is older than this is presumed dead and reset to
// pending by recovery. Independent of any per-type turnMaxMs() (B2) — the timer-driven
// heartbeat is what decouples liveness from per-turn work budget (§16 Md7).
export const RECOVERY_STALE_MS = 90_000;

// How often the runner tick runs the recovery sweep (in addition to the boot sweep).
export const RECOVERY_SWEEP_INTERVAL_MS = 30_000;

// Hard wall-clock ceiling on a single turn's execution (B2 watchdog, §7). A turn that
// neither completes nor reaches a terminal state within this budget is aborted by its own
// worker: the runner stops waiting, marks the job failed, and releases the heartbeat
// interval + per-user exec lock so the user is NEVER wedged by a hung turn. Deliberately
// INDEPENDENT of RECOVERY_STALE_MS — the timer-driven heartbeat (B1) already decoupled
// liveness from work budget, so a healthy long turn keeps heartbeating and is never
// recovered, while a hung turn is timed out by this ceiling. Configurable via chat.turnMaxMs
// for the (future) higher video budget; defaults to 5 min (300s) for chat — the prod trainer
// (DeepSeek-v4-pro @ high) can take ~150s for a single round on a large context, so the old
// 120s ceiling timed out healthy turns. The schema guarantees a positive integer, so there's
// no NaN hazard (a NaN setTimeout delay coerces to 0 and would abort every turn at ~0ms).
export function turnMaxMs(): number {
  return getConfig().chat.turnMaxMs;
}

// Pending-age watchdog ceiling (§16 Md5). A serialized turn (`chat_turn`/`close_day`) that
// has sat in `status='pending'` longer than this is presumed orphaned — the runner thread
// that should have claimed it died while the web server kept running — and is FAILED by the
// recovery sweep so it stops locking the composer (the running-jobs poll counts pending+
// running) and stops occupying the one-active-chat unique index (a retry would otherwise
// 409 forever).
//
// Why generous (2x the turn budget = 10 min by default): a legitimately-waiting `chat_turn` only
// ever queues BEHIND the exec lock, and the longest thing that lock can be held by is one
// `close_day` bounded by turnMaxMs(). So a healthy pending wait is at most ~one turnMaxMs() plus a
// poll cycle; 2x is comfortably beyond any legitimate queue depth at n=1 while still freeing a
// truly-stuck turn fast enough that the user isn't wedged for long. DERIVED from turnMaxMs() (not
// a standalone literal) so it stays above the turn budget automatically — including when config
// bumps turnMaxMs (the future higher video budget). The invariant is guarded by
// tests/server/jobs/constants.test.ts.
export function pendingMaxMs(): number {
  return 2 * turnMaxMs();
}
