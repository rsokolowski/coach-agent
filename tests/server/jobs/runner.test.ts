import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const events: { jobId: string; attempt: number; type: string; payload: unknown }[] = [];
const claimResults: Array<{ id: string; userId: string; goalId: string | null; type: string; payload: Record<string, unknown>; attempt?: number } | null> = [];
const completed: { jobId: string; attempt: number }[] = [];
const failed: { jobId: string; attempt: number; error: string }[] = [];
const requeued: string[] = [];
const requeuedRunning: { id: string; attempt: number }[] = [];
const upserts: Array<{ goalId: string; date: string; content: string }> = [];
const heartbeats: string[] = [];
const daySummaryRef: { current: unknown } = { current: null };

vi.mock('@/server/db/queries', () => ({
  // claimNextJob returns the claimed row; B3 added `attempt` to it. Tests that don't set an
  // explicit attempt default to 1 (a first claim), matching the real RETURNING.
  claimNextJob: vi.fn(() => {
    const r = claimResults.shift() ?? null;
    return Promise.resolve(r ? { attempt: 1, ...r } : null);
  }),
  appendJobEvent: vi.fn((jobId: string, attempt: number, type: string, payload: unknown) => {
    events.push({ jobId, attempt, type, payload });
    return Promise.resolve();
  }),
  markJobDone: vi.fn((id: string, attempt: number) => {
    completed.push({ jobId: id, attempt });
    return Promise.resolve();
  }),
  markJobFailed: vi.fn((id: string, attempt: number, e: string) => {
    failed.push({ jobId: id, attempt, error: e });
    return Promise.resolve();
  }),
  requeueJob: vi.fn((id: string) => {
    requeued.push(id);
    return Promise.resolve();
  }),
  requeueRunningJob: vi.fn((id: string, attempt: number) => {
    requeuedRunning.push({ id, attempt });
    return Promise.resolve();
  }),
  bumpHeartbeat: vi.fn((id: string) => {
    heartbeats.push(id);
    return Promise.resolve();
  }),
  getDaySummary: vi.fn(() => Promise.resolve(daySummaryRef.current)),
  upsertDaySummary: vi.fn((a: { goalId: string; date: string; content: string }) => {
    upserts.push({ goalId: a.goalId, date: a.date, content: a.content });
    return Promise.resolve();
  }),
}));

const recoverySweeps: number[] = [];
vi.mock('@/server/jobs/recover', () => ({
  runRecoverySweep: vi.fn((maxAgeMs?: number) => {
    recoverySweeps.push(maxAgeMs ?? -1);
    return Promise.resolve(0);
  }),
}));

// The per-user execution lock. By default it is always granted and records release()
// calls; individual tests override acquireUserExecLock to return null (contended).
const lockReleases: string[] = [];
type FakeLock = { release: () => Promise<void> };
const acquireUserExecLock = vi.fn(
  async (userId: string): Promise<FakeLock | null> => ({
    release: vi.fn(async () => {
      lockReleases.push(userId);
    }),
  }),
);
vi.mock('@/server/jobs/exec-lock', () => ({
  acquireUserExecLock: (...a: [string]) => acquireUserExecLock(...a),
}));

vi.mock('@/server/jobs/handlers/close-day', () => ({
  buildCloseDayAgentInput: vi.fn(async (a: { userId: string; goalId: string; jobId: string; date: string }) => ({
    userId: a.userId,
    activeGoalId: a.goalId,
    userMessage: `close ${a.date}`,
    recentMessages: [],
    invocationContext: 'close_day' as const,
    jobId: a.jobId,
  })),
}));

const runChatTurn = vi.fn(async (..._a: unknown[]) => {});
vi.mock('@/server/jobs/handlers/chat-turn', () => ({
  runChatTurn: (...a: unknown[]) => runChatTurn(...a),
}));

const runComebackTurn = vi.fn(async (..._a: unknown[]) => {});
vi.mock('@/server/jobs/handlers/comeback-turn', () => ({
  runComebackTurn: (...a: unknown[]) => runComebackTurn(...a),
}));

const runCompactWorkbook = vi.fn(async (..._a: unknown[]) => {});
vi.mock('@/server/jobs/handlers/compact-workbook', () => ({
  runCompactWorkbook: (...a: unknown[]) => runCompactWorkbook(...a),
}));

vi.mock('@/server/agent/loop', () => ({
  // The loop emits no per-token deltas (reply-at-final, Md2) — only tool_use/tool_result/
  // final/error. close_day persists every event it yields, so this fixture mirrors that set.
  runAgent: vi.fn(async function* () {
    yield { type: 'tool_use', toolUseId: 't1', name: 'append_note', input: {} };
    yield { type: 'tool_result', toolUseId: 't1', name: 'append_note', result: { ok: true } };
    yield { type: 'final', text: 'done', form: undefined };
  }),
}));

const researchExercise = vi.fn();
vi.mock('@/server/exercises/research', () => ({
  researchExercise: (...a: unknown[]) => researchExercise(...a),
}));
vi.mock('@/server/llm/budget', () => ({
  assertLlmAllowed: vi.fn(async () => null),
}));
vi.mock('@/server/exercises/reconcile', () => ({
  reconcileExerciseResearch: vi.fn(async () => 0),
}));
vi.mock('@/server/notifications/sweep', () => ({
  maybeRunMissedReportSweep: vi.fn(async () => {}),
}));

// LISTEN/NOTIFY (C4): startRunner subscribes a turn listener; a NOTIFY triggers an immediate
// tick. We capture the onNotify callback so the test can fire a synthetic notification, and
// observe stop() so the HMR/stop path's cleanup is verified.
let capturedOnNotify: (() => void) | null = null;
const listenerStop = vi.fn(async () => {});
const startTurnListener = vi.fn((onNotify: () => void) => {
  capturedOnNotify = onNotify;
  return { stop: listenerStop };
});
vi.mock('@/server/jobs/notify', () => ({
  startTurnListener: (onNotify: () => void) => startTurnListener(onNotify),
  notifyTurnEnqueued: vi.fn(async () => {}),
}));

import {
  processOneJob,
  runnerTick,
  startRunner,
  stopRunner,
  drainForShutdown,
  resetShutdownStateForTests,
} from '@/server/jobs/runner';
import { TURN_HEARTBEAT_MS, RECOVERY_STALE_MS, turnMaxMs } from '@/server/jobs/constants';
import { maybeRunMissedReportSweep } from '@/server/notifications/sweep';
import { runRecoverySweep } from '@/server/jobs/recover';
import { bumpHeartbeat } from '@/server/db/queries';
import { assertLlmAllowed } from '@/server/llm/budget';

beforeEach(() => {
  events.length = 0;
  claimResults.length = 0;
  completed.length = 0;
  failed.length = 0;
  requeued.length = 0;
  requeuedRunning.length = 0;
  lockReleases.length = 0;
  upserts.length = 0;
  heartbeats.length = 0;
  recoverySweeps.length = 0;
  daySummaryRef.current = null;
  runChatTurn.mockReset();
  runChatTurn.mockResolvedValue(undefined);
  runComebackTurn.mockReset();
  runComebackTurn.mockResolvedValue(undefined);
  runCompactWorkbook.mockReset();
  runCompactWorkbook.mockResolvedValue(undefined);
  researchExercise.mockReset();
  researchExercise.mockResolvedValue({ status: 'done', videoUrl: 'https://x' });
  acquireUserExecLock.mockReset();
  acquireUserExecLock.mockImplementation(async (userId: string) => ({
    release: vi.fn(async () => {
      lockReleases.push(userId);
    }),
  }));
  vi.mocked(maybeRunMissedReportSweep).mockClear();
  vi.mocked(runRecoverySweep).mockClear();
  vi.mocked(bumpHeartbeat).mockClear();
  capturedOnNotify = null;
  startTurnListener.mockClear();
  listenerStop.mockClear();
  stopRunner();
  // A prior test's drainForShutdown deliberately leaves the module-global drain flag set (prod
  // exits right after; see runner.ts). Reset it so this test's ticks/claims aren't suppressed.
  resetShutdownStateForTests();
  vi.mocked(assertLlmAllowed).mockReset();
  vi.mocked(assertLlmAllowed).mockResolvedValue(null);
});

describe('processOneJob', () => {
  it('returns false when no job is pending', async () => {
    claimResults.push(null);
    const r = await processOneJob();
    expect(r).toBe(false);
    expect(completed).toEqual([]);
  });

  it('claims, runs handler, persists all events, marks done', async () => {
    daySummaryRef.current = { content: 'already written' };
    claimResults.push({
      id: 'job-1',
      userId: 'u1',
      goalId: 'g1',
      type: 'close_day',
      payload: { date: '2026-06-12' },
    });
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(events.map((e) => e.type)).toEqual(['tool_use', 'tool_result', 'final']);
    // Every persisted event carries the claimed attempt (threaded through dispatchJob).
    expect(events.every((e) => e.attempt === 1)).toBe(true);
    expect(completed).toEqual([{ jobId: 'job-1', attempt: 1 }]);
    expect(failed).toEqual([]);
  });

  it('marks the job failed on handler error', async () => {
    const { runAgent } = await import('@/server/agent/loop');
    vi.mocked(runAgent).mockImplementationOnce(async function* () {
      throw new Error('boom');
    });
    claimResults.push({
      id: 'job-2',
      userId: 'u1',
      goalId: 'g1',
      type: 'close_day',
      payload: { date: '2026-06-13' },
    });
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(completed).toEqual([]);
    expect(failed).toEqual([{ jobId: 'job-2', attempt: 1, error: expect.stringContaining('boom') }]);
  });

  it('marks the job failed when type is unknown', async () => {
    claimResults.push({
      id: 'job-3',
      userId: 'u1',
      goalId: 'g1',
      type: 'unknown_type' as never,
      payload: {},
    });
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(failed).toEqual([{ jobId: 'job-3', attempt: 1, error: expect.stringContaining('unknown_type') }]);
  });

  it('runs exercise_research jobs (slug payload) via researchExercise and marks done', async () => {
    claimResults.push({
      id: 'job-ex-1',
      userId: 'u1',
      goalId: null,
      type: 'exercise_research',
      payload: { slug: 'podciaganie' },
    });
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(researchExercise).toHaveBeenCalledWith({ userId: 'u1', slug: 'podciaganie' });
    expect(events.map((e) => e.type)).toEqual(['final']);
    expect(completed).toEqual([{ jobId: 'job-ex-1', attempt: 1 }]);
    expect(failed).toEqual([]);
  });

  it('maps legacy {exerciseName} payloads through slugify', async () => {
    claimResults.push({
      id: 'job-ex-legacy',
      userId: 'u1',
      goalId: null,
      type: 'exercise_research',
      payload: { exerciseName: 'podciąganie' },
    });
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(researchExercise).toHaveBeenCalledWith({ userId: 'u1', slug: 'podciaganie' });
    expect(completed).toEqual([{ jobId: 'job-ex-legacy', attempt: 1 }]);
    expect(failed).toEqual([]);
  });

  it('marks exercise_research failed when both slug and exerciseName are missing', async () => {
    claimResults.push({
      id: 'job-ex-2',
      userId: 'u1',
      goalId: null,
      type: 'exercise_research',
      payload: {},
    });
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(researchExercise).not.toHaveBeenCalled();
    expect(completed).toEqual([]);
    expect(failed).toEqual([{ jobId: 'job-ex-2', attempt: 1, error: expect.stringContaining('slug') }]);
  });

  it('runs compact_workbook without the exec lock and marks it done', async () => {
    claimResults.push({
      id: 'j1',
      userId: 'u1',
      goalId: 'g1',
      type: 'compact_workbook',
      payload: {},
      attempt: 0,
    });
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(acquireUserExecLock).not.toHaveBeenCalled(); // non-serialized: never blocks chat
    expect(runCompactWorkbook).toHaveBeenCalledOnce();
    // markJobDone('j1', 0): completed records (jobId, attempt) from the claimed attempt.
    expect(completed).toEqual([{ jobId: 'j1', attempt: 0 }]);
    expect(failed).toEqual([]);
  });

  it('dispatches chat_turn jobs to the runChatTurn handler with the job', async () => {
    const job = {
      id: 'job-chat-1',
      userId: 'u1',
      goalId: 'g1',
      type: 'chat_turn',
      payload: { turnId: 'job-chat-1' },
    };
    claimResults.push(job);
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(runChatTurn).toHaveBeenCalledOnce();
    // The job is passed, plus the watchdog's AbortSignal threaded as the 2nd arg (C2) so a
    // cooperative agent stops promptly when the turn budget is exceeded.
    expect(runChatTurn).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'job-chat-1', type: 'chat_turn' }),
      expect.any(AbortSignal),
    );
  });

  it('dispatches comeback_turn jobs to the runComebackTurn handler, then marks done', async () => {
    const job = {
      id: 'job-cb-1',
      userId: 'u1',
      goalId: 'g1',
      type: 'comeback_turn',
      payload: { role: 'comeback_opener', resume: false, goalId: 'g1' },
    };
    claimResults.push(job);
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(runComebackTurn).toHaveBeenCalledOnce();
    // The job + the watchdog's AbortSignal (mirrors chat_turn), and a terminal markJobDone.
    expect(runComebackTurn).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'job-cb-1', type: 'comeback_turn' }),
      expect.any(AbortSignal),
    );
    expect(completed).toEqual([{ jobId: 'job-cb-1', attempt: 1 }]);
  });

  it('serializes comeback_turn: acquires + releases the per-user exec lock around it', async () => {
    claimResults.push({
      id: 'job-cb-lock',
      userId: 'u-cb',
      goalId: 'g1',
      type: 'comeback_turn',
      payload: { role: 'comeback_opener', resume: false, goalId: 'g1' },
    });
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(acquireUserExecLock).toHaveBeenCalledWith('u-cb');
    expect(runComebackTurn).toHaveBeenCalledOnce();
    expect(lockReleases).toEqual(['u-cb']);
  });

  it('requeues a comeback_turn (does NOT run it) when the user exec lock is contended', async () => {
    // A chat_turn holding the lock means the comeback_turn must queue BEHIND it (so its history
    // already contains the chat reply — the anti-re-answer guarantee). Contended → requeue.
    acquireUserExecLock.mockResolvedValueOnce(null);
    claimResults.push({
      id: 'job-cb-busy',
      userId: 'u-cb-busy',
      goalId: 'g1',
      type: 'comeback_turn',
      payload: { role: 'comeback_opener', resume: false, goalId: 'g1' },
    });
    const r = await processOneJob();
    expect(r).toBe(false);
    expect(requeued).toEqual(['job-cb-busy']);
    expect(runComebackTurn).not.toHaveBeenCalled();
    expect(completed).toEqual([]);
  });

  it('marks a comeback_turn failed (and releases the lock) when its handler throws', async () => {
    runComebackTurn.mockRejectedValueOnce(new Error('cb boom'));
    claimResults.push({
      id: 'job-cb-fail',
      userId: 'u-cb-fail',
      goalId: 'g1',
      type: 'comeback_turn',
      payload: { role: 'comeback_opener', resume: false, goalId: 'g1' },
    });
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(failed).toEqual([
      { jobId: 'job-cb-fail', attempt: 1, error: expect.stringContaining('cb boom') },
    ]);
    expect(lockReleases).toEqual(['u-cb-fail']);
  });

  it('threads the CLAIMED attempt (not a hardcoded value) into the terminal + event writes', async () => {
    // A re-claimed job arrives at attempt=3; every markJobDone/appendJobEvent for this run
    // must be guarded on THAT attempt so a zombie from attempt<3 is a no-op (§16 M2).
    daySummaryRef.current = { content: 'already written' };
    claimResults.push({
      id: 'job-attempt-3',
      userId: 'u1',
      goalId: 'g1',
      type: 'close_day',
      payload: { date: '2026-06-12' },
      attempt: 3,
    });
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(completed).toEqual([{ jobId: 'job-attempt-3', attempt: 3 }]);
    // Every persisted event for this run carries attempt=3.
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.jobId === 'job-attempt-3' && e.attempt === 3)).toBe(true);
  });

  it('threads the claimed attempt into markJobFailed on the error path', async () => {
    const { runAgent } = await import('@/server/agent/loop');
    vi.mocked(runAgent).mockImplementationOnce(async function* () {
      throw new Error('boom');
    });
    claimResults.push({
      id: 'job-fail-attempt-2',
      userId: 'u1',
      goalId: 'g1',
      type: 'close_day',
      payload: { date: '2026-06-13' },
      attempt: 2,
    });
    await processOneJob();
    expect(failed).toEqual([{ jobId: 'job-fail-attempt-2', attempt: 2, error: expect.stringContaining('boom') }]);
    // The error event is attempt-guarded on the same claimed attempt.
    expect(events).toEqual([{ jobId: 'job-fail-attempt-2', attempt: 2, type: 'error', payload: { error: expect.stringContaining('boom') } }]);
  });

  it('skips exercise_research when the spend gate blocks', async () => {
    vi.mocked(assertLlmAllowed).mockResolvedValue('global');
    claimResults.push({
      id: 'j1',
      userId: 'u1',
      goalId: null,
      type: 'exercise_research',
      payload: { slug: 'pushup' },
    });
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(researchExercise).not.toHaveBeenCalled();
    expect(completed).toEqual([{ jobId: 'j1', attempt: 1 }]); // benign: reconciler re-enqueues later
    expect(failed).toEqual([]);
  });

  it('dispatches close_day jobs through the close-day handler', async () => {
    daySummaryRef.current = { content: 'already written' };
    claimResults.push({
      id: 'job-close-1',
      userId: 'u1',
      goalId: 'g1',
      type: 'close_day',
      payload: { date: '2026-05-22' },
    });
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(events.map((e) => e.type)).toEqual(['tool_use', 'tool_result', 'final']);
    expect(completed).toEqual([{ jobId: 'job-close-1', attempt: 1 }]);
    expect(failed).toEqual([]);
  });

  it('writes a fallback day summary when close_day finishes without write_day_summary', async () => {
    daySummaryRef.current = null;
    claimResults.push({
      id: 'job-close-2',
      userId: 'u1',
      goalId: 'g1',
      type: 'close_day',
      payload: { date: '2026-05-23' },
    });
    await processOneJob();
    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toMatchObject({ goalId: 'g1', date: '2026-05-23' });
    expect(completed).toEqual([{ jobId: 'job-close-2', attempt: 1 }]);
  });

  it('does not write a fallback when a day summary already exists', async () => {
    daySummaryRef.current = { content: 'trainer wrote one' };
    claimResults.push({
      id: 'job-close-3',
      userId: 'u1',
      goalId: 'g1',
      type: 'close_day',
      payload: { date: '2026-05-24' },
    });
    await processOneJob();
    expect(upserts).toEqual([]);
    expect(completed).toEqual([{ jobId: 'job-close-3', attempt: 1 }]);
  });
});

describe('processOneJob — per-user execution lock (design Z)', () => {
  it('acquires then releases the lock around a successful close_day job', async () => {
    daySummaryRef.current = { content: 'already written' };
    claimResults.push({
      id: 'job-lock-1',
      userId: 'u-lock',
      goalId: 'g1',
      type: 'close_day',
      payload: { date: '2026-06-01' },
    });
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(acquireUserExecLock).toHaveBeenCalledWith('u-lock');
    expect(completed).toEqual([{ jobId: 'job-lock-1', attempt: 1 }]);
    expect(lockReleases).toEqual(['u-lock']);
  });

  it('acquires then releases the lock around a chat_turn job', async () => {
    claimResults.push({
      id: 'job-lock-chat',
      userId: 'u-chat',
      goalId: 'g1',
      type: 'chat_turn',
      payload: { turnId: 'job-lock-chat' },
    });
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(acquireUserExecLock).toHaveBeenCalledWith('u-chat');
    expect(runChatTurn).toHaveBeenCalledOnce();
    expect(completed).toEqual([{ jobId: 'job-lock-chat', attempt: 1 }]);
    expect(lockReleases).toEqual(['u-chat']);
  });

  it('releases the lock even when the job handler throws', async () => {
    runChatTurn.mockRejectedValueOnce(new Error('handler boom'));
    claimResults.push({
      id: 'job-lock-fail',
      userId: 'u-fail',
      goalId: 'g1',
      type: 'chat_turn',
      payload: { turnId: 'job-lock-fail' },
    });
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(failed).toEqual([{ jobId: 'job-lock-fail', attempt: 1, error: expect.stringContaining('handler boom') }]);
    // The lock MUST be released on the failure path.
    expect(lockReleases).toEqual(['u-fail']);
  });

  it('releases the lock even when markJobDone throws', async () => {
    const { markJobDone } = await import('@/server/db/queries');
    vi.mocked(markJobDone).mockRejectedValueOnce(new Error('done write failed'));
    claimResults.push({
      id: 'job-lock-done-fail',
      userId: 'u-donefail',
      goalId: 'g1',
      type: 'chat_turn',
      payload: { turnId: 'job-lock-done-fail' },
    });
    const r = await processOneJob();
    expect(r).toBe(true);
    // markJobDone threw, so the catch marks it failed; the lock still releases.
    expect(lockReleases).toEqual(['u-donefail']);
  });

  it('un-claims the job and does NOT run it when the lock is contended', async () => {
    acquireUserExecLock.mockResolvedValueOnce(null);
    claimResults.push({
      id: 'job-lock-busy',
      userId: 'u-busy',
      goalId: 'g1',
      type: 'chat_turn',
      payload: { turnId: 'job-lock-busy' },
    });
    const r = await processOneJob();
    // Nothing processed this slot.
    expect(r).toBe(false);
    expect(requeued).toEqual(['job-lock-busy']);
    expect(runChatTurn).not.toHaveBeenCalled();
    expect(completed).toEqual([]);
    expect(failed).toEqual([]);
    expect(lockReleases).toEqual([]);
  });

  it('un-claims the job (does NOT strand it as running) when lock acquisition throws', async () => {
    // claimNextJob has already set the job to status='running'; if acquireUserExecLock
    // throws (DB blip / pool exhausted), the job must be requeued, not left 'running'.
    acquireUserExecLock.mockRejectedValueOnce(new Error('pool exhausted'));
    claimResults.push({
      id: 'job-lock-acq-throw',
      userId: 'u-acqthrow',
      goalId: 'g1',
      type: 'chat_turn',
      payload: { turnId: 'job-lock-acq-throw' },
    });
    const r = await processOneJob();
    expect(r).toBe(false);
    expect(requeued).toEqual(['job-lock-acq-throw']);
    expect(runChatTurn).not.toHaveBeenCalled();
    expect(completed).toEqual([]);
    // Not marked failed — a transient infra error leaves it pending for a later claim.
    expect(failed).toEqual([]);
  });

  it('does NOT take the lock for exercise_research jobs', async () => {
    claimResults.push({
      id: 'job-ex-nolock',
      userId: 'u-ex',
      goalId: null,
      type: 'exercise_research',
      payload: { slug: 'podciaganie' },
    });
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(acquireUserExecLock).not.toHaveBeenCalled();
    expect(completed).toEqual([{ jobId: 'job-ex-nolock', attempt: 1 }]);
  });
});

describe('processOneJob — timer-driven heartbeat (§7, §16 Md7)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('heartbeats a long-running job via the wall-clock timer (NOT loop progress) and clears on completion', async () => {
    // A single SLOW tool call: the handler stays pending across several heartbeat
    // intervals without the loop making any progress. Liveness must come from the
    // wall-clock timer alone.
    let resolveHandler!: () => void;
    runChatTurn.mockImplementationOnce(
      () =>
        new Promise<void>((res) => {
          resolveHandler = res;
        }),
    );
    claimResults.push({
      id: 'job-hb-1',
      userId: 'u-hb',
      goalId: 'g1',
      type: 'chat_turn',
      payload: { turnId: 'job-hb-1' },
    });

    const done = processOneJob();
    // The handler is pending. Advance wall-clock past three heartbeat intervals.
    await vi.advanceTimersByTimeAsync(TURN_HEARTBEAT_MS * 3 + 1);
    expect(heartbeats.filter((id) => id === 'job-hb-1').length).toBeGreaterThanOrEqual(3);

    // Finish the job; the interval must be cleared in the finally.
    resolveHandler();
    await done;

    const afterCompletion = heartbeats.length;
    await vi.advanceTimersByTimeAsync(TURN_HEARTBEAT_MS * 3 + 1);
    // No further heartbeats after completion → the interval was cleared.
    expect(heartbeats.length).toBe(afterCompletion);
  });

  it('clears the heartbeat interval even when the handler throws', async () => {
    runChatTurn.mockImplementationOnce(
      () =>
        new Promise<void>((_res, rej) => {
          setTimeout(() => rej(new Error('slow boom')), TURN_HEARTBEAT_MS * 2);
        }),
    );
    claimResults.push({
      id: 'job-hb-throw',
      userId: 'u-hb2',
      goalId: 'g1',
      type: 'chat_turn',
      payload: { turnId: 'job-hb-throw' },
    });

    const done = processOneJob();
    await vi.advanceTimersByTimeAsync(TURN_HEARTBEAT_MS * 2 + 1);
    await done;

    // The job heartbeat at least once while running.
    expect(heartbeats.filter((id) => id === 'job-hb-throw').length).toBeGreaterThanOrEqual(1);
    // dispatchJob caught the throw → marked failed.
    expect(failed).toEqual([{ jobId: 'job-hb-throw', attempt: 1, error: expect.stringContaining('slow boom') }]);

    const after = heartbeats.length;
    await vi.advanceTimersByTimeAsync(TURN_HEARTBEAT_MS * 3 + 1);
    // Interval cleared on the failure path too.
    expect(heartbeats.length).toBe(after);
  });

  it('heartbeats exercise_research jobs too (all job types are kept alive)', async () => {
    researchExercise.mockImplementationOnce(
      () =>
        new Promise((res) => {
          setTimeout(() => res({ status: 'done' }), TURN_HEARTBEAT_MS + 1);
        }),
    );
    claimResults.push({
      id: 'job-hb-ex',
      userId: 'u-hb-ex',
      goalId: null,
      type: 'exercise_research',
      payload: { slug: 'podciaganie' },
    });
    const done = processOneJob();
    await vi.advanceTimersByTimeAsync(TURN_HEARTBEAT_MS + 1);
    await done;
    expect(heartbeats.filter((id) => id === 'job-hb-ex').length).toBeGreaterThanOrEqual(1);
  });
});

describe('processOneJob — TURN_MAX_MS watchdog (durable turns §7, B2)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('aborts a hung turn at TURN_MAX_MS, marks it failed, clears the heartbeat, and releases the lock — even when the handler never resolves AND ignores the signal', async () => {
    // The non-negotiable guarantee: a handler that NEVER resolves and IGNORES its abort
    // signal must still be bounded by the runner's own timeout race. The job is marked
    // failed (timeout), the heartbeat interval stops, and the exec lock is released, so
    // processOneJob returns and the user is never wedged.
    runChatTurn.mockImplementationOnce(
      () =>
        new Promise<void>(() => {
          // Intentionally never resolves and never observes the signal.
        }),
    );
    claimResults.push({
      id: 'job-timeout-1',
      userId: 'u-timeout',
      goalId: 'g1',
      type: 'chat_turn',
      payload: { turnId: 'job-timeout-1' },
      attempt: 4,
    });

    const done = processOneJob();
    // Advance the wall-clock past the turn budget; the race fires the timeout branch.
    await vi.advanceTimersByTimeAsync(turnMaxMs() + 1);
    const r = await done;

    expect(r).toBe(true);
    expect(failed).toHaveLength(1);
    // The watchdog's markJobFailed is guarded on the CLAIMED attempt (so a zombie dispatch
    // that later writes under the same attempt is no-op'd by the status='running' guard).
    expect(failed[0]).toMatchObject({ jobId: 'job-timeout-1', attempt: 4 });
    expect(failed[0]!.error.toLowerCase()).toContain('timeout');
    expect(completed).toEqual([]);
    // The exec lock was released (user not wedged).
    expect(lockReleases).toEqual(['u-timeout']);

    // The heartbeat interval was cleared: no further bumps after the timeout.
    const after = heartbeats.length;
    await vi.advanceTimersByTimeAsync(TURN_HEARTBEAT_MS * 3 + 1);
    expect(heartbeats.length).toBe(after);
  });

  it('aborts an exercise_research turn at TURN_MAX_MS too (the watchdog applies to every turn)', async () => {
    researchExercise.mockImplementationOnce(
      () =>
        new Promise(() => {
          // never resolves, ignores the signal
        }),
    );
    claimResults.push({
      id: 'job-timeout-ex',
      userId: 'u-timeout-ex',
      goalId: null,
      type: 'exercise_research',
      payload: { slug: 'podciaganie' },
    });
    const done = processOneJob();
    await vi.advanceTimersByTimeAsync(turnMaxMs() + 1);
    const r = await done;
    expect(r).toBe(true);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ jobId: 'job-timeout-ex' });
    expect(failed[0]!.error.toLowerCase()).toContain('timeout');
  });

  it('does NOT double-mark a job that completes just before TURN_MAX_MS', async () => {
    // The handler resolves right before the deadline. The completed terminal write must
    // win; the timeout must NOT also mark it failed (no double-terminal).
    runChatTurn.mockImplementationOnce(
      () =>
        new Promise<void>((res) => {
          setTimeout(res, turnMaxMs() - 1);
        }),
    );
    claimResults.push({
      id: 'job-just-in-time',
      userId: 'u-jit',
      goalId: 'g1',
      type: 'chat_turn',
      payload: { turnId: 'job-just-in-time' },
    });

    const done = processOneJob();
    await vi.advanceTimersByTimeAsync(turnMaxMs() + 10);
    await done;

    expect(completed).toEqual([{ jobId: 'job-just-in-time', attempt: 1 }]);
    expect(failed).toEqual([]);
    expect(lockReleases).toEqual(['u-jit']);
  });

  it('does not fire the timeout for a normal fast job (no regression)', async () => {
    daySummaryRef.current = { content: 'already written' };
    claimResults.push({
      id: 'job-fast',
      userId: 'u-fast',
      goalId: 'g1',
      type: 'close_day',
      payload: { date: '2026-06-12' },
    });
    const r = await processOneJob();
    expect(r).toBe(true);
    expect(completed).toEqual([{ jobId: 'job-fast', attempt: 1 }]);
    expect(failed).toEqual([]);
  });
});

describe('runnerTick', () => {
  it('runs the missed-report sweep each tick', async () => {
    // No jobs pending: the drain loop is a clean no-op so we test only the wiring.
    claimResults.push(null);
    await runnerTick();
    expect(maybeRunMissedReportSweep).toHaveBeenCalledOnce();
  });

  it('runs the periodic recovery sweep off the tick (not only at boot)', async () => {
    // The throttle keys off a module-level `lastRecoverySweepAt` that other tests in this
    // file (which also call runnerTick) stamp with a REAL Date.now(). Pin the fake clock a
    // full year ahead of any such real timestamp so the throttle window is unambiguously
    // open on the first tick here — order-independent, not a hair's-breadth offset.
    vi.useFakeTimers({ now: Date.now() + 365 * 24 * 60 * 60_000 });
    try {
      // First tick fires the sweep (window open), then it is throttled to the cadence.
      claimResults.push(null);
      await runnerTick();
      expect(runRecoverySweep).toHaveBeenCalledTimes(1);
      expect(recoverySweeps[0]).toBe(RECOVERY_STALE_MS);

      // A tick right away does NOT re-sweep (throttled to the wall-clock cadence).
      claimResults.push(null);
      await runnerTick();
      expect(runRecoverySweep).toHaveBeenCalledTimes(1);

      // After the cadence elapses, the next tick sweeps again.
      await vi.advanceTimersByTimeAsync(60_000);
      claimResults.push(null);
      await runnerTick();
      expect(runRecoverySweep).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('startRunner — LISTEN/NOTIFY wake (C4)', () => {
  afterEach(() => {
    stopRunner();
  });

  it('subscribes a turn listener on start', () => {
    startRunner();
    expect(startTurnListener).toHaveBeenCalledOnce();
    expect(capturedOnNotify).toBeTypeOf('function');
  });

  it('runs an immediate tick when a NOTIFY arrives (in addition to the 2s poll)', async () => {
    startRunner();
    // A pending job is waiting; firing the captured onNotify should drain it without waiting
    // for the poll interval.
    claimResults.push({
      id: 'job-notify-1',
      userId: 'u-notify',
      goalId: 'g1',
      type: 'chat_turn',
      payload: { turnId: 'job-notify-1' },
    });
    capturedOnNotify!();
    // The tick is async (void runnerTick()); wait for the job to be claimed + completed.
    await vi.waitFor(() => {
      expect(completed).toEqual([{ jobId: 'job-notify-1', attempt: 1 }]);
    });
  });

  it('stops the listener when the runner stops (HMR-guard cleanup)', () => {
    startRunner();
    stopRunner();
    expect(listenerStop).toHaveBeenCalledOnce();
  });

  it('a NOTIFY during a running tick is a no-op (the running guard keeps the claim loop non-reentrant)', async () => {
    startRunner();
    // With bounded concurrency the tick launches jobs WITHOUT awaiting them, so a slow job no
    // longer holds the tick open. Hold the tick open where it still blocks: mid-claim, inside
    // acquireUserExecLock. A burst of notifies while the tick is parked there must NOT start a
    // second overlapping runnerTick (the `running` guard) — observable as claimNextJob/
    // acquireUserExecLock each firing exactly once for the single pending job.
    let releaseAcquire!: () => void;
    acquireUserExecLock.mockImplementationOnce(
      () =>
        new Promise((res) => {
          releaseAcquire = () =>
            res({
              release: vi.fn(async () => {
                lockReleases.push('u-burst');
              }),
            });
        }),
    );
    claimResults.push({
      id: 'job-burst-1',
      userId: 'u-burst',
      goalId: 'g1',
      type: 'chat_turn',
      payload: { turnId: 'job-burst-1' },
    });
    capturedOnNotify!(); // starts the tick; it parks inside the held acquireUserExecLock
    await vi.waitFor(() => expect(acquireUserExecLock).toHaveBeenCalledOnce());
    // A burst of notifies while the tick is mid-claim must NOT spawn overlapping ticks.
    capturedOnNotify!();
    capturedOnNotify!();
    expect(acquireUserExecLock).toHaveBeenCalledOnce();
    releaseAcquire();
    await vi.waitFor(() => expect(completed).toEqual([{ jobId: 'job-burst-1', attempt: 1 }]));
  });
});

describe('drainForShutdown — graceful SIGTERM drain', () => {
  afterEach(() => {
    stopRunner();
  });

  it('requeues an in-flight job (guarded, with its attempt) when the grace expires', async () => {
    // Hold the chat handler open past the grace so the job is still 'running' when the drain
    // gives up waiting; it must be requeued so the next boot reclaims it immediately.
    let releaseHandler!: () => void;
    runChatTurn.mockImplementationOnce(
      () => new Promise<void>((res) => { releaseHandler = res; }),
    );
    claimResults.push({
      id: 'job-shut-1',
      userId: 'u-shut',
      goalId: 'g1',
      type: 'chat_turn',
      payload: { turnId: 'job-shut-1' },
      attempt: 4,
    });
    // Start processing WITHOUT awaiting: the job is now in flight (dispatchWithHeartbeat set
    // inFlightJob) and blocked on the held handler.
    const inflight = processOneJob();
    await vi.waitFor(() => expect(runChatTurn).toHaveBeenCalledOnce());

    // A tiny grace: the handler is still held, so the drain requeues the in-flight job.
    await drainForShutdown(30);
    expect(requeuedRunning).toEqual([{ id: 'job-shut-1', attempt: 4 }]);
    // The unconditional requeue (exec-lock contention path) is NOT used here.
    expect(requeued).toEqual([]);

    // Let the held handler finish so the pending promise settles and inFlightJob clears.
    releaseHandler();
    await inflight;
  });

  it('does not requeue when the in-flight job finishes within the grace', async () => {
    // The default runChatTurn resolves immediately, so by the time the drain polls, the job has
    // reached its terminal state and inFlightJob is null.
    claimResults.push({
      id: 'job-shut-2',
      userId: 'u-shut',
      goalId: 'g1',
      type: 'chat_turn',
      payload: { turnId: 'job-shut-2' },
    });
    await processOneJob();
    await drainForShutdown(500);
    expect(requeuedRunning).toEqual([]);
    expect(completed).toContainEqual({ jobId: 'job-shut-2', attempt: 1 });
  });

  it('is a no-op requeue when the runner is idle at shutdown', async () => {
    await drainForShutdown(30);
    expect(requeuedRunning).toEqual([]);
    expect(requeued).toEqual([]);
  });
});

describe('runnerTick — bounded cross-user concurrency slot pool (K=5)', () => {
  // A stateful model of the REAL per-user advisory exec lock: granting a userId while it is held
  // returns null (contended), releasing frees it. This lets the unit tests exercise same-user
  // serialization the way real Postgres enforces it; the real-PG proof is in the integration suite.
  function modelExecLock(): Set<string> {
    const held = new Set<string>();
    acquireUserExecLock.mockImplementation(async (userId: string) => {
      if (held.has(userId)) return null; // another slot holds this user's lock → contended
      held.add(userId);
      return {
        release: vi.fn(async () => {
          held.delete(userId);
          lockReleases.push(userId);
        }),
      };
    });
    return held;
  }

  // Make chat_turn handlers BLOCK until explicitly resolved, keyed by job id, so we can hold jobs
  // "in flight" and observe how many run concurrently.
  function blockingChatHandlers(): Map<string, () => void> {
    const resolvers = new Map<string, () => void>();
    runChatTurn.mockImplementation((...args: unknown[]) => {
      const job = args[0] as { id: string };
      return new Promise<void>((res) => {
        resolvers.set(job.id, res);
      });
    });
    return resolvers;
  }

  afterEach(() => {
    stopRunner();
  });

  it('dispatches at most JOB_CONCURRENCY (5) jobs at once; a 6th starts when one finishes', async () => {
    modelExecLock();
    const resolvers = blockingChatHandlers();
    // 6 ready jobs from 6 DIFFERENT users (so the exec lock never serializes them).
    for (let i = 1; i <= 6; i++) {
      claimResults.push({
        id: `job-${i}`,
        userId: `u${i}`,
        goalId: 'g1',
        type: 'chat_turn',
        payload: { turnId: `job-${i}` },
      });
    }

    await runnerTick();
    // Exactly 5 launched (slot cap); the 6th is NOT even claimed (loop breaks at the cap).
    expect(runChatTurn).toHaveBeenCalledTimes(5);
    expect(claimResults).toHaveLength(1); // job-6 still queued

    // Finish one → its completion chains a tick that claims + launches the 6th (no poll wait).
    resolvers.get('job-1')!();
    await vi.waitFor(() => expect(runChatTurn).toHaveBeenCalledTimes(6));
    expect(claimResults).toHaveLength(0);

    // Drain the rest so no job leaks into the module-global in-flight set across tests.
    for (const [, resolve] of resolvers) resolve();
    await vi.waitFor(() => expect(lockReleases).toHaveLength(6));
  });

  it('runs DIFFERENT users concurrently: two users both dispatched in a single tick', async () => {
    modelExecLock();
    const resolvers = blockingChatHandlers();
    claimResults.push({ id: 'job-a', userId: 'uA', goalId: 'g1', type: 'chat_turn', payload: {} });
    claimResults.push({ id: 'job-b', userId: 'uB', goalId: 'g1', type: 'chat_turn', payload: {} });

    await runnerTick();
    // The old serial runner would block on job-a and never reach job-b in one tick. Both launched.
    expect(runChatTurn).toHaveBeenCalledTimes(2);
    expect(requeued).toEqual([]);
    // Both are in flight SIMULTANEOUSLY: both handlers are registered and still pending.
    expect(resolvers.has('job-a')).toBe(true);
    expect(resolvers.has('job-b')).toBe(true);
    expect(completed).toEqual([]); // neither has finished

    resolvers.get('job-a')!();
    resolvers.get('job-b')!();
    await vi.waitFor(() => expect(lockReleases).toHaveLength(2));
  });

  it('keeps the SAME user strictly serial: a 2nd job for a busy user is requeued, not run', async () => {
    modelExecLock();
    const resolvers = blockingChatHandlers();
    // Two serialized jobs for the SAME user: a chat_turn plus a comeback_turn queued behind it.
    claimResults.push({ id: 'job-a', userId: 'u1', goalId: 'g1', type: 'chat_turn', payload: {} });
    claimResults.push({
      id: 'job-b',
      userId: 'u1',
      goalId: 'g1',
      type: 'comeback_turn',
      payload: { role: 'comeback_opener', resume: false, goalId: 'g1' },
    });

    await runnerTick();
    // job-a acquires u1's lock and runs; job-b is claimed but the lock is contended → requeued.
    expect(runChatTurn).toHaveBeenCalledOnce();
    expect(runChatTurn).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'job-a' }),
      expect.any(AbortSignal),
    );
    expect(runComebackTurn).not.toHaveBeenCalled(); // never ran concurrently with job-a
    expect(requeued).toEqual(['job-b']);

    resolvers.get('job-a')!();
    await vi.waitFor(() => expect(lockReleases).toEqual(['u1']));
  });

  it('drains ALL in-flight jobs on shutdown: requeues each straggler (guarded, with its attempt)', async () => {
    modelExecLock();
    const resolvers = blockingChatHandlers();
    for (let i = 1; i <= 3; i++) {
      claimResults.push({
        id: `job-${i}`,
        userId: `u${i}`,
        goalId: 'g1',
        type: 'chat_turn',
        payload: {},
        attempt: 2,
      });
    }

    await runnerTick();
    expect(runChatTurn).toHaveBeenCalledTimes(3);

    // Grace expires with all 3 still running → each is requeued (guarded, carrying its attempt).
    await drainForShutdown(30);
    expect(requeuedRunning).toHaveLength(3);
    expect(requeuedRunning).toEqual(
      expect.arrayContaining([
        { id: 'job-1', attempt: 2 },
        { id: 'job-2', attempt: 2 },
        { id: 'job-3', attempt: 2 },
      ]),
    );
    // The unconditional requeue (exec-lock contention path) is NOT used here.
    expect(requeued).toEqual([]);

    // Let the held handlers finish so nothing leaks into the in-flight set across tests.
    for (const [, resolve] of resolvers) resolve();
    await vi.waitFor(() => expect(lockReleases).toHaveLength(3));
  });

  it('a straggler settling AFTER the drain does NOT chain a claim in the dying process', async () => {
    // The drain requeues the zombie straggler and leaves shuttingDown latched. When the zombie
    // finally settles, launchJob's completion chain must be suppressed — otherwise the dying
    // process would re-claim the job it JUST requeued and strand it 'running' until the next
    // boot's stale sweep.
    modelExecLock();
    const resolvers = blockingChatHandlers();
    claimResults.push({ id: 'job-z', userId: 'uZ', goalId: 'g1', type: 'chat_turn', payload: {} });

    await runnerTick();
    expect(runChatTurn).toHaveBeenCalledOnce();
    await drainForShutdown(30);
    expect(requeuedRunning).toEqual([{ id: 'job-z', attempt: 1 }]);

    // The requeued job is claimable again in the DB; model that with a fresh pending row.
    claimResults.push({ id: 'job-z', userId: 'uZ', goalId: 'g1', type: 'chat_turn', payload: {}, attempt: 2 });

    // The zombie settles post-drain. Its completion chain must NOT claim anything.
    resolvers.get('job-z')!();
    await vi.waitFor(() => expect(lockReleases).toEqual(['uZ'])); // it settled (slot + lock freed)
    await new Promise((r) => setTimeout(r, 20)); // give a (wrongly) chained tick time to claim
    expect(claimResults).toHaveLength(1); // still queued: no claim ran after the drain
    expect(runChatTurn).toHaveBeenCalledOnce(); // and nothing re-dispatched
  });
});
