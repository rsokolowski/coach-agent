import {
  appendJobEvent,
  bumpHeartbeat,
  claimNextJob,
  getDaySummary,
  markJobDone,
  markJobFailed,
  requeueJob,
  requeueRunningJob,
  upsertDaySummary,
} from '@/server/db/queries';
import {
  TURN_HEARTBEAT_MS,
  RECOVERY_STALE_MS,
  RECOVERY_SWEEP_INTERVAL_MS,
  turnMaxMs,
} from '@/server/jobs/constants';
import { getConfig } from '@/server/config';
import { acquireUserExecLock, type ExecLock } from '@/server/jobs/exec-lock';
import { runRecoverySweep } from '@/server/jobs/recover';
import { startTurnListener, type TurnListener } from '@/server/jobs/notify';
import { buildCloseDayAgentInput } from '@/server/jobs/handlers/close-day';
import { runChatTurn } from '@/server/jobs/handlers/chat-turn';
import { runComebackTurn } from '@/server/jobs/handlers/comeback-turn';
import { runCompactWorkbook } from '@/server/jobs/handlers/compact-workbook';
import { runAgent } from '@/server/agent/loop';
import { assertLlmAllowed } from '@/server/llm/budget';
import { researchExercise } from '@/server/exercises/research';
import { reconcileExerciseResearch } from '@/server/exercises/reconcile';
import { slugifyExercise } from '@/server/exercises/slug';
import { maybeRunMissedReportSweep } from '@/server/notifications/sweep';
import { log } from '@/server/log';

type ClaimedJob = NonNullable<Awaited<ReturnType<typeof claimNextJob>>>;

// Job types that must never execute concurrently for the same user. The runner holds a
// per-user session-scoped advisory lock (design Z) across their whole execution.
// `exercise_research` is deliberately absent — it runs concurrently (spec §14).
function isSerializedType(type: string): boolean {
  return type === 'chat_turn' || type === 'close_day' || type === 'comeback_turn';
}

// Acquire the per-user execution lock for a serialized job, or requeue it (back to 'pending')
// and return null when it can't run right now. Shared by processOneJob (awaits to completion) and
// the slot-pool claim loop (launches without awaiting) so both take the lock identically. Two
// non-run outcomes, both a requeue:
//   - acquisition THREW (pool exhausted, DB blip, connection reset): the job is already
//     status='running' from claimNextJob, so we MUST un-claim it back to pending — otherwise it
//     strands as 'running' and the one-active-chat unique index wedges every future chat_turn for
//     that user until boot-time recovery.
//   - acquisition returned null (another flow for this user already holds the session exec lock):
//     a benign requeue-and-retry. Single-process: effectively unreachable — claims are serialized
//     (safeTick's `running` guard makes the claim loop non-reentrant) and each claim's exec-lock
//     acquire completes BEFORE the next claim runs, so a locked user's rows are already skipped
//     by claim time. Multi-worker: reachable in the narrow window between one worker's
//     claimNextJob committing (releasing the claim's xact lock) and its exec-lock acquire taking
//     the session lock, where another worker claims the same user's next job. Correct there too:
//     no double-run, no spin — the requeued job isn't re-claimable until the holder releases (a
//     held session exec lock makes claimNextJob skip that user, since the xact lock and the exec
//     lock share one key).
async function acquireOrRequeue(job: ClaimedJob): Promise<ExecLock | null> {
  let lock: ExecLock | null;
  try {
    lock = await acquireUserExecLock(job.userId);
  } catch (err) {
    log.error({ jobId: job.id, err }, 'exec-lock acquisition failed; un-claiming job');
    await requeueJob(job.id);
    return null;
  }
  if (lock === null) {
    await requeueJob(job.id);
    return null;
  }
  return lock;
}

// Process exactly one pending job TO COMPLETION (awaited). Returns true if a job was processed
// (whether it succeeded or failed), false if no job was available OR a serialized job was skipped
// because another flow for the same user is executing. This is the synchronous single-job entry
// point used by the integration tests; the live runner loop fills concurrency slots via
// claimAndLaunch instead (it launches jobs WITHOUT awaiting, so different users run in parallel).
export async function processOneJob(): Promise<boolean> {
  const job = await claimNextJob();
  if (!job) return false;

  if (!isSerializedType(job.type)) {
    // exercise_research (and any future concurrent type) runs without the per-user lock,
    // but still heartbeats so a long research call isn't recovered out from under itself.
    await dispatchWithHeartbeat(job);
    return true;
  }

  // Serialized job: hold the per-user execution lock for its entire lifetime.
  const lock = await acquireOrRequeue(job);
  if (lock === null) return false; // threw or contended — already requeued

  try {
    await dispatchWithHeartbeat(job);
  } finally {
    // The single most important line in the task: release on success, on a thrown error,
    // AND if dispatchJob's own terminal write (markJobDone) throws. A leaked lock wedges
    // the user's turns until process restart. release() never throws.
    await lock.release();
  }
  return true;
}

// Claim one pending job and LAUNCH it into a concurrency slot without awaiting it (so a
// different user's job can be claimed and launched right after). Returns:
//   'launched' — a job now occupies a slot (an `inFlight` entry) and is running in the background,
//   'empty'    — nothing claimable,
//   'requeued' — a serialized job was claimed but couldn't take the exec lock (see runnerTick).
async function claimAndLaunch(): Promise<'launched' | 'empty' | 'requeued'> {
  const job = await claimNextJob();
  if (!job) return 'empty';
  if (!isSerializedType(job.type)) {
    launchJob(job, null);
    return 'launched';
  }
  const lock = await acquireOrRequeue(job);
  if (lock === null) return 'requeued';
  launchJob(job, lock);
  return 'launched';
}

// Run a claimed job in a slot, fire-and-forget. dispatchWithHeartbeat registers the job in
// `inFlight` (for the drain) and always writes its own terminal state, so the slot is ALWAYS
// freed — a slot can't leak and shrink the pool permanently. Here we only (a) release the exec
// lock (if the job is serialized) once it settles, and (b) completion-chain one more tick so a
// queued job fills the freed slot immediately rather than waiting for the next poll.
function launchJob(job: ClaimedJob, lock: ExecLock | null): void {
  void (async () => {
    try {
      await dispatchWithHeartbeat(job);
    } catch (err) {
      // dispatchJob catches its own errors and marks the job terminal; a throw reaching here is
      // only from the watchdog branch's own terminal write (markJobFailed) failing. Non-fatal
      // (recovery reclaims it). Swallow so the slot still frees and no unhandled rejection crashes
      // the process.
      log.error({ jobId: job.id, err }, 'in-flight job dispatch threw');
    } finally {
      // release() never throws by contract; guard anyway so the slot-free + completion-chain
      // below always run even if it somehow does.
      try {
        if (lock) await lock.release();
      } catch (err) {
        log.warn({ jobId: job.id, err }, 'exec-lock release threw');
      }
      // Completion-chained re-claim: fill the just-freed slot now. safeTick's `running` guard
      // makes this a no-op if a tick is already in flight (the next poll then refills), and the
      // shuttingDown check keeps the drain from re-claiming during shutdown.
      if (!shuttingDown) void safeTick();
    }
  })();
}

// Run a claimed job with a wall-clock liveness heartbeat AND a turnMaxMs() watchdog. A
// setInterval (NOT loop-driven) bumps `heartbeat_at` every TURN_HEARTBEAT_MS for the job's
// whole lifetime, so a long single tool call keeps the lease fresh and recovery never
// reclaims a healthy worker (§16 Md7). The interval is ALWAYS cleared in the finally.
//
// The watchdog (B2, §7) is the non-negotiable guarantee: a turn that neither completes nor
// reaches terminal within turnMaxMs() is BOUNDED. We race dispatchJob against a setTimeout
// that fires ac.abort(); if the timeout wins, we mark the job failed (only if dispatchJob
// hasn't already settled it — no double-terminal) and RETURN, so the caller's finally
// (processOneJob or launchJob) releases the lock. The race holds EVEN IF dispatchJob ignores the abort (a genuinely-stuck
// non-abortable operation) — that's why it's a Promise.race, not just an AbortSignal. We also
// thread ac.signal into dispatchJob → runAgent so a cooperative agent stops promptly and a
// zombie LLM call doesn't keep burning tokens.
async function dispatchWithHeartbeat(job: ClaimedJob): Promise<void> {
  // Track the executing job in the in-flight set so a SIGTERM drain can requeue it if the grace
  // expires. Up to JOB_CONCURRENCY jobs run at once (different users), so this is a MAP keyed by
  // job id (was a single slot in the pre-concurrency runner). Deleted in the finally AFTER
  // dispatchJob's terminal write has landed, so an id's ABSENCE reliably means "reached terminal".
  inFlight.set(job.id, { attempt: job.attempt });
  const heartbeat = setInterval(() => {
    // Fire-and-forget: a transient bump failure is non-fatal (the next tick retries, and
    // a truly dead worker stops bumping anyway). Swallow so an unhandled rejection can't
    // crash the process.
    void bumpHeartbeat(job.id).catch((err) => {
      log.warn({ jobId: job.id, err }, 'heartbeat bump failed');
    });
  }, TURN_HEARTBEAT_MS);

  const ac = new AbortController();
  // `settled` flips the instant dispatchJob resolves (it has, by then, written its own
  // terminal state). The timeout branch checks it so a job that completed just before the
  // deadline is never ALSO marked failed (no double-terminal) — a pure runner-level guard
  // that doesn't depend on the DB attempt-guard (B3) being in place.
  let settled = false;
  let timedOut = false;
  const turnMax = turnMaxMs();
  const timeout = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, turnMax);

  try {
    await new Promise<void>((resolve, reject) => {
      dispatchJob(job, ac.signal).then(
        () => {
          settled = true;
          resolve();
        },
        (err) => {
          settled = true;
          reject(err);
        },
      );
      ac.signal.addEventListener(
        'abort',
        () => {
          // Only the watchdog timeout aborts the signal here; if dispatchJob already settled,
          // its terminal write won and we ignore the (now-late) abort.
          if (settled) return;
          resolve();
        },
        { once: true },
      );
    });

    // The watchdog won the race and dispatchJob never settled: mark the job failed so it's
    // terminal (not stranded 'running'), then return so the lock + heartbeat release.
    if (timedOut && !settled) {
      const msg = `turn exceeded turnMaxMs (${turnMax}ms): timeout`;
      log.error({ jobId: job.id, turnMaxMs: turnMax }, 'turn timed out; aborting and failing job');
      // Attempt-guarded: a zombie dispatch that keeps running (and later writes its own
      // terminal under the SAME attempt) is a no-op once this status='running'→'failed' win
      // lands (markJobDone/markJobFailed additionally guard on status='running' — §16 M2).
      await markJobFailed(job.id, job.attempt, msg);
    }
  } finally {
    clearTimeout(timeout);
    clearInterval(heartbeat);
    inFlight.delete(job.id);
  }
}

// Dispatch + terminal handling for one claimed job. Lock + heartbeat + watchdog management
// live in processOneJob/dispatchWithHeartbeat; this only runs the job and writes its terminal
// state. `signal` is the watchdog's AbortSignal — threaded into runAgent so a cooperative
// agent stops promptly when the turn budget is exceeded.
async function dispatchJob(job: ClaimedJob, signal?: AbortSignal): Promise<void> {
  try {
    if (job.type === 'chat_turn') {
      // C2: run the chat turn on the runner (role:'chat', durable events, turn_id reply).
      // The watchdog's `signal` is threaded so a cooperative agent stops promptly when the
      // turn budget is exceeded. runChatTurn writes its own events + reply; markJobDone here
      // stamps the terminal state (a throw propagates → markJobFailed below).
      await runChatTurn(job, signal);
      await markJobDone(job.id, job.attempt);
    } else if (job.type === 'comeback_turn') {
      // The comeback/resume opener as a BACKGROUND, advisory-lock-serialized turn (spec phase 6):
      // it runs AFTER any active chat_turn commits (isSerializedType above), so its history
      // already contains the prior reply and it cannot re-answer. runComebackTurn writes its own
      // events + the source='proactive' reply; markJobDone stamps the terminal state.
      await runComebackTurn(job, signal);
      await markJobDone(job.id, job.attempt);
    } else if (job.type === 'close_day') {
      if (!job.goalId) throw new Error('close_day job missing goalId');
      const payload = job.payload as { date?: string };
      if (!payload?.date) throw new Error('close_day job missing date');
      const input = await buildCloseDayAgentInput({
        userId: job.userId,
        goalId: job.goalId,
        jobId: job.id,
        date: payload.date,
      });
      for await (const event of runAgent({ ...input, signal })) {
        if (event.type === 'activity') continue; // liveness pulse, never the durable log
        await appendJobEvent(job.id, job.attempt, event.type, event as unknown as Record<string, unknown>);
      }
      // The closed-day UI state hinges on a day_summaries row; the agent is told to
      // write one but LLM compliance isn't guaranteed. Backstop deterministically.
      if (!(await getDaySummary(job.goalId, payload.date))) {
        log.warn({ jobId: job.id }, 'close_day finished without write_day_summary; writing fallback');
        await upsertDaySummary({
          userId: job.userId,
          goalId: job.goalId,
          date: payload.date,
          content: 'Dzień zamknięty. Trener nie zostawił komentarza.',
        });
      }
      await markJobDone(job.id, job.attempt);
    } else if (job.type === 'exercise_research') {
      // Legacy payloads ({exerciseName}) may still sit in the queue from before the
      // global-index deploy; map them through the same slugify the migration used.
      // TODO: delete the exerciseName fallback (and its runner test) once the post-deploy
      // job queue has drained — it only exists for jobs enqueued before the global-index
      // migration.
      const payload = job.payload as { slug?: string; exerciseName?: string };
      const slug =
        payload?.slug ?? (payload?.exerciseName ? slugifyExercise(payload.exerciseName) : '');
      if (!slug) throw new Error('exercise_research job missing slug');
      if (await assertLlmAllowed(job.userId)) {
        log.warn({ jobId: job.id, userId: job.userId }, 'spend gate blocked exercise_research; skipping');
        await markJobDone(job.id, job.attempt); // idempotent: slug stays pending; reconciler re-enqueues
        return;
      }
      const result = await researchExercise({ userId: job.userId, slug });
      await appendJobEvent(job.id, job.attempt, 'final', {
        type: 'final',
        text: `exercise_research ${slug}: ${result.status}`,
      });
      await markJobDone(job.id, job.attempt);
    } else if (job.type === 'compact_workbook') {
      // Non-serialized (no exec lock): folds live workbook notes into part A. Idempotent.
      await runCompactWorkbook(job, signal);
      await markJobDone(job.id, job.attempt);
    } else {
      throw new Error(`unknown job type: ${job.type}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error({ jobId: job.id, err }, 'job failed');
    await appendJobEvent(job.id, job.attempt, 'error', { error: msg });
    await markJobFailed(job.id, job.attempt, msg);
  }
}

// --- runner loop (singleton, started from instrumentation.ts) ---

// Max jobs running concurrently across DIFFERENT users (same-user stays strictly serial via the
// per-user advisory exec lock — see claimNextJob/exec-lock.ts). Jobs are I/O-bound (LLM
// streaming), so a slot costs ~one pinned DB connection + timers, not CPU. A deliberate fixed
// ceiling (NOT an env var), sized against the pg pool (client.ts max=20: 5 pinned exec-lock conns
// + 5 active loops' queries + SSE pollers + page loads).
const JOB_CONCURRENCY = 5;

let intervalId: ReturnType<typeof setInterval> | null = null;
let turnListener: TurnListener | null = null;
let running = false;
let tickCount = 0;
// Jobs currently executing in dispatchWithHeartbeat, keyed by id (up to JOB_CONCURRENCY entries).
// Its size is the number of occupied concurrency slots; the shutdown drain reads it to requeue
// every straggler. Was a single slot in the pre-concurrency runner.
const inFlight = new Map<string, { attempt: number }>();
// Set true by the shutdown drain so an in-flight tick's drain loop stops claiming NEW jobs
// (stopRunner only stops future ticks; a tick already past its guard keeps draining).
let shuttingDown = false;
let shutdownRegistered = false;
// Bounded grace we give the in-flight turn to finish on shutdown before requeueing it. Kept
// well under a typical orchestrator SIGTERM→SIGKILL window (Docker default 10s → we exit
// before that; compose can extend via stop_grace_period) so the container exits promptly.
const SHUTDOWN_GRACE_MS = 8_000;
// Wall-clock timestamp of the last recovery sweep (0 = never). The sweep runs on its own
// cadence off the tick (in addition to the boot sweep in instrumentation.ts) so a worker
// that died mid-job is reclaimed within ~RECOVERY_SWEEP_INTERVAL_MS, not only at restart.
let lastRecoverySweepAt = 0;

// One unit of runner work: drain a burst of jobs, periodically reconcile research, run
// the recovery sweep, and run the missed-report nag sweep. Exported so it can be
// unit-tested without timers.
export async function runnerTick(): Promise<void> {
  // Claim-and-launch into free concurrency slots. Each launch occupies a slot (an `inFlight`
  // entry) for the job's whole lifetime; the loop fills slots until the queue is empty or the pool
  // is full, then returns WITHOUT awaiting the launched jobs — that non-awaiting is what makes
  // different users' jobs run in parallel while the per-user exec lock keeps a single user serial.
  // A completed job frees its slot and completion-chains another tick (launchJob), so queued work
  // starts immediately rather than on the next poll.
  //
  // Bounded iterations (JOB_CONCURRENCY * 2): at most JOB_CONCURRENCY launches, plus a margin for
  // the exec-lock-contention requeue. Single-process that path is effectively unreachable: this
  // loop is the only claimer (non-reentrant via safeTick's `running` guard) and it awaits each
  // claim's exec-lock acquire BEFORE the next claim, so a locked user's rows are already skipped
  // at claim time. Multi-worker it's reachable — in the window between one worker's claimNextJob
  // committing (releasing the claim's xact lock) and its acquireUserExecLock taking the session
  // lock, another worker can claim the SAME user's next job; the loser then requeues. Either way
  // it CANNOT hot-loop: a requeue only happens when the session exec lock is HELD, and a held
  // session lock makes the very next claimNextJob skip that user (the advisory xact lock and the
  // session exec lock share one key), so the requeued job isn't re-claimable until its holder
  // releases — progress, not a spin.
  for (let i = 0; i < JOB_CONCURRENCY * 2; i++) {
    if (shuttingDown) break; // stop claiming NEW jobs once a shutdown drain has begun
    if (inFlight.size >= JOB_CONCURRENCY) break; // pool full
    const outcome = await claimAndLaunch();
    if (outcome === 'empty') break;
  }
  // Reconcile the exercise-research queue ~once a minute (ticks are jobs.runnerPollMs).
  tickCount++;
  if (tickCount % Math.max(1, Math.round(60_000 / getConfig().jobs.runnerPollMs)) === 0) {
    await reconcileExerciseResearch();
  }
  // Periodic lease recovery: reclaim jobs whose worker died without reaching terminal.
  // Throttled to a wall-clock cadence (the tick is faster than the sweep needs to be).
  // Non-overlapping by construction: runnerTick itself can't overlap (the `running` guard
  // in startRunner), and direct test calls are awaited serially.
  const now = Date.now();
  if (now - lastRecoverySweepAt >= RECOVERY_SWEEP_INTERVAL_MS) {
    lastRecoverySweepAt = now;
    await runRecoverySweep(RECOVERY_STALE_MS);
  }
  // Missed-report push nag: cheap no-op unless a 20:00/08:00 slot is due (Europe/Warsaw).
  await maybeRunMissedReportSweep();
}

// One guarded runner tick. The `running` flag makes a tick non-reentrant: a NOTIFY that
// arrives while a tick is in flight is a no-op (the in-flight tick drains everything
// claimable), so a burst of notifies collapses to at most one extra tick. Both the poll
// interval AND the LISTEN/NOTIFY wake go through here, so they share the one guard.
async function safeTick(): Promise<void> {
  if (running || shuttingDown) return; // skip overlapping ticks / any tick after shutdown began
  running = true;
  try {
    // Kept inside the try so a sweep/reconciler throw can't kill the runner loop.
    await runnerTick();
  } catch (err) {
    log.error({ err }, 'runner tick crashed');
  } finally {
    running = false;
  }
}

export function startRunner(): void {
  if (intervalId !== null) return; // already started (HMR safety)
  shuttingDown = false; // a fresh start clears any prior drain flag (HMR / test re-entry)
  // The boot sweep in instrumentation.ts runs right before this; stamp the throttle so the
  // first tick doesn't redundantly re-sweep ~2s later. The next sweep is one cadence out.
  lastRecoverySweepAt = Date.now();
  const pollMs = getConfig().jobs.runnerPollMs;
  intervalId = setInterval(() => {
    void safeTick();
  }, pollMs);
  // LISTEN/NOTIFY (C4): an acked chat_turn fires `notifyTurnEnqueued()` after commit, which
  // wakes this tick in ~ms instead of waiting up to jobs.runnerPollMs. The poll above stays
  // the floor — a dropped LISTEN connection (handled by reconnect inside the listener) never
  // stops job processing. The `running` guard means a notify during a tick is a no-op.
  turnListener = startTurnListener(() => {
    void safeTick();
  });
  log.info({ pollMs }, 'job runner started');
}

export function stopRunner(): void {
  if (intervalId !== null) {
    clearInterval(intervalId);
    intervalId = null;
  }
  if (turnListener !== null) {
    // UNLISTEN + release the dedicated connection. Fire-and-forget on stop (HMR / shutdown):
    // stop() never throws and we don't block the caller on a network round-trip.
    void turnListener.stop();
    turnListener = null;
  }
}

// --- graceful shutdown (SIGTERM/SIGINT) ---
//
// On `docker compose up -d` (deploy) the container is sent SIGTERM. Without a handler the
// process dies mid-turn and the in-flight `chat_turn` strands as status='running', wedging the
// user's composer (the one-active unique index) until the recovery sweep reclaims it after
// RECOVERY_STALE_MS (~90s). This drain stops claiming new jobs, gives the in-flight turn a
// bounded grace to finish on its own, then — if it hasn't — requeues it so the NEXT boot
// re-runs it immediately. The turn is idempotent under re-run (reply keyed by turn_id, events
// cleared on re-claim), so a requeued turn costs a redundant run but never a duplicate reply.
//
// Requeue-safety (the completed-then-requeued race): between snapshotting `inFlight` and each
// requeue landing, an in-flight dispatch could reach terminal (markJobDone/markJobFailed).
// requeueRunningJob is guarded on (id, attempt, status='running') EXACTLY like those terminal
// writes, so whichever commits first wins: if the job finished, the guarded requeue matches 0
// rows (no resurrection); if it's still running, the requeue flips it to pending and the job's
// own later terminal write (same attempt) then no-ops. Both orderings are benign. With bounded
// concurrency there can be up to JOB_CONCURRENCY stragglers; each is requeued independently.
export async function drainForShutdown(graceMs: number = SHUTDOWN_GRACE_MS): Promise<void> {
  if (shuttingDown) return; // idempotent (double signal / SIGTERM+SIGINT)
  shuttingDown = true;
  stopRunner(); // stop the poll interval + turn listener: no new ticks are scheduled

  const deadline = Date.now() + graceMs;
  // Also wait on `running` (a tick in flight), not just the in-flight set: between claimNextJob()
  // committing and dispatchWithHeartbeat registering the job there are awaits (exec-lock
  // acquisition), so sampling only inFlight in that window could log "drained cleanly" and strand
  // a just-claimed job. Polling `running` keeps waiting until the tick either registers the job
  // (the requeue below then covers it) or finishes cleanly.
  while ((running || inFlight.size > 0) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }

  const stranded = [...inFlight.entries()];
  if (stranded.length > 0) {
    log.warn(
      { count: stranded.length, graceMs },
      'shutdown grace expired with jobs in flight; requeueing so the next boot reclaims them immediately',
    );
    for (const [id, { attempt }] of stranded) {
      try {
        await requeueRunningJob(id, attempt);
      } catch (err) {
        // Non-fatal: the boot recovery sweep still reclaims it (just after the ~90s stale window).
        log.error({ jobId: id, err }, 'shutdown requeue failed; recovery sweep will reclaim it');
      }
    }
  } else {
    log.info('runner drained cleanly on shutdown; no in-flight job to requeue');
  }

  // Deliberately LEAVE shuttingDown = true. A requeued straggler is a zombie still executing;
  // if it settles after this resolves (and before the prod caller's process.exit), launchJob's
  // completion chain would otherwise run safeTick and re-claim the job we JUST requeued —
  // stranding it 'running' in the dying process until the next boot's ~90s stale sweep. The
  // flag suppresses that chain (and any other claim) for the remainder of the process. Prod
  // never restarts a drained runner in-process; startRunner (fresh start / HMR) and the
  // test-only resetShutdownStateForTests() are the explicit resets.
}

// Test-only: clear the drain flag so a test file can run multiple drain scenarios (and direct
// runnerTick calls) against the module-global state. Prod never resets after a drain — see the
// note at the end of drainForShutdown.
export function resetShutdownStateForTests(): void {
  shuttingDown = false;
}

// Register process signal handlers that drain the runner then exit. Guarded against double
// registration (HMR / repeated instrumentation imports) like startRunner's intervalId guard.
// We add listeners, which disables Node's default terminate-on-signal, so we MUST exit
// ourselves once the drain settles. `exec node server.js` (Dockerfile) makes this the PID-1
// process, so this handler is what actually sees the deploy's SIGTERM. Next standalone would
// otherwise race us with its OWN SIGTERM cleanup (server.close() → process.exit(143), often
// sub-second when no HTTP connections are open — killing the process before the grace ever
// requeues); the Dockerfile sets NEXT_MANUAL_SIG_HANDLE=1 so Next never registers it and this
// handler owns the full shutdown.
export function registerShutdownHandlers(): void {
  if (shutdownRegistered) return;
  shutdownRegistered = true;
  // Drive at most ONE drain across signal TYPES: SIGTERM then a stray SIGINT (or vice versa)
  // reuses the same promise and exits only after that drain settles, so a cross-type second
  // signal can't preempt an in-progress drain's requeue with an early process.exit. A REPEATED
  // same-type signal, however, hard-kills via Node's default (process.once deregisters the
  // handler) — deliberately kept as the operator's force-kill escape hatch for a wedged drain.
  let shutdownPromise: Promise<void> | null = null;
  const onSignal = (signal: NodeJS.Signals) => {
    log.info({ signal }, 'shutdown signal received; draining job runner');
    shutdownPromise ??= drainForShutdown();
    void shutdownPromise.finally(() => process.exit(0));
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
}
