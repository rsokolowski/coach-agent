import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AgentEvent } from '@/server/agent/types';

// C2: runChatTurn runs a chat turn on the runner (role:'chat', durable events, turn_id
// reply). The user chat_messages row (turn_id = job.id) was already inserted by C3's ack,
// so this handler reproduces only the agent-execution + terminal parts of route.ts:
//   - describe newly-sent photos so the text turn has descriptions
//   - prepend the exerciseContext block built from DB truth
//   - load recent history; role:'chat'; pass job.id as jobId + the runner's signal
//   - append every event to the durable log (the loop emits only tool_use/tool_result/
//     final/error — reply-at-final, no deltas)
//   - compute the post-run cta (comeback fully reconciled this turn → enable_notifications)
//   - upsert the assistant reply keyed by turn_id (idempotent under re-run)
// Everything is mocked at the module boundary — no real DB/LLM.

const appended: { jobId: string; attempt: number; type: string; payload: unknown }[] = [];
const upserts: Array<{ turnId: string; userId: string; goalId: string | null; content: string; metadata: Record<string, unknown> }> = [];

// Mock runAgent but keep stand-ins for the constant reply texts the handler re-uses.
vi.mock('@/server/agent/loop', () => ({
  runAgent: vi.fn(),
  TRAINER_BUDGET_MESSAGE: 'Na dziś wykorzystaliśmy budżet — wróćmy do tego jutro.',
  TRAINER_PARTIAL_PLAN_MESSAGE: 'Część zmian w planie udało mi się zapisać (mock).',
  TRAINER_GOAL_SAVED_MESSAGE: 'Twój cel jest już zapisany (mock).',
}));

vi.mock('@/server/db/queries', () => ({
  appendJobEvent: vi.fn((jobId: string, attempt: number, type: string, payload: unknown) => {
    appended.push({ jobId, attempt, type, payload });
    return Promise.resolve();
  }),
  updateJobActivity: vi.fn(async () => {}),
  upsertAssistantTurnMessage: vi.fn((a: { turnId: string; userId: string; goalId: string | null; content: string; metadata: Record<string, unknown> }) => {
    upserts.push(a);
    return Promise.resolve();
  }),
  listRecentChatMessages: vi.fn(async () => []),
  listUnclosedDays: vi.fn(async () => []),
  userHasPushSubscription: vi.fn(async () => false),
  isNotifyPromptMuted: vi.fn(async () => false),
  touchGoalActivity: vi.fn(async () => {}),
  // plan_ready CTA's before/after plan-item count. A constant 0 can never satisfy
  // before===0 && after>0, so it stays inert in this handler suite.
  countPlanItems: vi.fn(async () => 0),
  // Only consulted by the aborted-turn partial-progress check when the turn started with no
  // goal at all; inert (null) by default.
  getActiveGoal: vi.fn(async () => null),
}));

vi.mock('@/server/notifications/webpush', () => ({ vapidConfigured: vi.fn(() => true) }));
vi.mock('@/server/photos/describe', () => ({ describeNewPhoto: vi.fn(async () => null) }));
const ownedPhotos: { current: Array<{ id: string; mime: string; width: number; height: number }> } = { current: [] };
vi.mock('@/server/photos/store', () => ({
  savePhotoDescription: vi.fn(async () => true),
  getOwnedPhotos: vi.fn(async () => ownedPhotos.current),
}));
vi.mock('@/server/llm/gemini', () => ({ eyesModelId: () => 'mock-describer' }));
vi.mock('@/server/log', () => ({ log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

// Clip pipeline (durable path mirrors route.ts): re-resolve metadata, watch synchronously,
// thread the clip to runAgent, then nudge analyze_clip if the overview said analyzable but no
// analysis landed. Defaults: no clip owned, watch returns null, no prior analysis.
const ownedClips: { current: Array<{ id: string; mime: string; durationSec: number | null }> } = { current: [] };
const clipOverview: { current: { analyzable: boolean } | null } = { current: null };
const clipAnalyzed: { current: boolean } = { current: false };
vi.mock('@/server/clips/store', () => ({
  getOwnedClips: vi.fn(async () => ownedClips.current),
  clipHasAnalysis: vi.fn(async () => clipAnalyzed.current),
}));
vi.mock('@/server/clips/watch', () => ({ watchClip: vi.fn(async () => clipOverview.current) }));
vi.mock('@/server/llm/budget', () => ({ assertLlmAllowed: vi.fn(async () => null) }));

// The plan-item fetch for exerciseContext goes through db.client. Default: no rows.
const planItemRows: { current: unknown[] } = { current: [] };
vi.mock('@/server/db/client', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: () => Promise.resolve(planItemRows.current) }),
      }),
    }),
  },
}));

import { runChatTurn } from '@/server/jobs/handlers/chat-turn';
import { runAgent } from '@/server/agent/loop';
import {
  listUnclosedDays,
  userHasPushSubscription,
  isNotifyPromptMuted,
  countPlanItems,
  updateJobActivity,
} from '@/server/db/queries';
import { vapidConfigured } from '@/server/notifications/webpush';
import { describeNewPhoto } from '@/server/photos/describe';
import { watchClip } from '@/server/clips/watch';
import { assertLlmAllowed } from '@/server/llm/budget';

type Job = {
  id: string;
  userId: string;
  goalId: string | null;
  type: string;
  payload: Record<string, unknown>;
  attempt: number;
};

function makeJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job-1',
    userId: 'u1',
    goalId: 'g1',
    type: 'chat_turn',
    payload: { message: 'cześć', goalId: 'g1' },
    attempt: 3,
    ...overrides,
  };
}

function yields(events: AgentEvent[]) {
  vi.mocked(runAgent).mockImplementation(async function* () {
    for (const e of events) yield e;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  appended.length = 0;
  upserts.length = 0;
  planItemRows.current = [];
  ownedPhotos.current = [];
  ownedClips.current = [];
  clipOverview.current = null;
  clipAnalyzed.current = false;
  vi.mocked(assertLlmAllowed).mockResolvedValue(null);
  vi.mocked(listUnclosedDays).mockReset();
  // Same once-queue hygiene as listUnclosedDays: the plan_ready cases queue a 0->>0 transition
  // via mockResolvedValueOnce, so reset to the inert default (0) each test to drain any leftover
  // queue and keep every other case (which never sets a plan) inert.
  vi.mocked(countPlanItems).mockReset().mockResolvedValue(0 as never);
  vi.mocked(vapidConfigured).mockReturnValue(true);
  vi.mocked(userHasPushSubscription).mockResolvedValue(false);
  vi.mocked(isNotifyPromptMuted).mockResolvedValue(false);
  vi.mocked(describeNewPhoto).mockResolvedValue(null);
});

describe('runChatTurn', () => {
  it('appends every event with job.attempt, and upserts the reply by turn_id', async () => {
    yields([
      { type: 'tool_use', toolUseId: 't1', name: 'get_plan', input: {} },
      { type: 'tool_result', toolUseId: 't1', name: 'get_plan', result: { ok: true } },
      { type: 'final', text: 'Gotowe!', goalId: 'g1' },
    ]);

    await runChatTurn(makeJob() as never);

    // The loop emits no deltas (reply-at-final); every event is appended in order with the
    // job's attempt (the `final` is re-appended enriched below).
    const types = appended.map((e) => e.type);
    expect(types).toEqual(['tool_use', 'tool_result', 'final']);
    for (const e of appended) {
      expect(e.jobId).toBe('job-1');
      expect(e.attempt).toBe(3);
    }

    // The assistant reply is upserted by turn_id (= job.id), idempotent under re-run.
    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toMatchObject({
      turnId: 'job-1',
      userId: 'u1',
      goalId: 'g1',
      content: 'Gotowe!',
    });
  });

  it('routes activity events to updateJobActivity and never appends them to the event log', async () => {
    yields([
      { type: 'activity', phase: 'thinking' },
      { type: 'tool_use', toolUseId: 't1', name: 'get_plan', input: {} },
      { type: 'tool_result', toolUseId: 't1', name: 'get_plan', result: { ok: true } },
      { type: 'final', text: 'Gotowe!', goalId: 'g1' },
    ]);

    await runChatTurn(makeJob() as never);

    // The activity pulse is an in-place UPDATE, keyed by job.id — never the durable log.
    expect(vi.mocked(updateJobActivity)).toHaveBeenCalledWith('job-1', 'thinking');
    expect(appended.some((e) => e.type === 'activity')).toBe(false);
    // The non-activity events still flow to the durable log in order.
    expect(appended.map((e) => e.type)).toEqual(['tool_use', 'tool_result', 'final']);
  });

  it('passes role:chat (invocationContext) and job.id as jobId to runAgent', async () => {
    yields([{ type: 'final', text: 'ok', goalId: 'g1' }]);
    await runChatTurn(makeJob() as never);
    const input = vi.mocked(runAgent).mock.calls[0]![0];
    expect(input.invocationContext).toBe('chat');
    expect(input.jobId).toBe('job-1');
    expect(input.userMessage).toContain('cześć');
    expect(input.activeGoalId).toBe('g1');
  });

  it('uses the end-of-turn goalId from the final event for the reply row', async () => {
    // A mid-turn create_goal makes a goal active; the final carries the end-of-turn goal.
    yields([{ type: 'final', text: 'Cel utworzony', goalId: 'g-new' }]);
    await runChatTurn(makeJob({ goalId: null, payload: { message: 'mój cel', goalId: null } }) as never);
    expect(upserts[0]!.goalId).toBe('g-new');
  });

  it('stamps cta=enable_notifications when a comeback is fully reconciled this turn', async () => {
    // before>0, after===0, vapid configured, not subscribed, not muted → cta.
    vi.mocked(listUnclosedDays)
      .mockResolvedValueOnce([{ plannedDate: '2026-06-10' }, { plannedDate: '2026-06-11' }] as never)
      .mockResolvedValueOnce([] as never);
    yields([{ type: 'final', text: 'Nadrobione!', goalId: 'g1' }]);

    await runChatTurn(makeJob() as never);

    expect(upserts[0]!.metadata.cta).toBe('enable_notifications');
    // The enriched final (carrying cta) is what got appended to the durable log.
    const finalEvent = appended.find((e) => e.type === 'final')!.payload as { cta?: string };
    expect(finalEvent.cta).toBe('enable_notifications');
  });

  it('does NOT stamp the cta when there were no unclosed days (not a comeback)', async () => {
    vi.mocked(listUnclosedDays).mockResolvedValueOnce([] as never);
    yields([{ type: 'final', text: 'ok', goalId: 'g1' }]);
    await runChatTurn(makeJob() as never);
    expect(upserts[0]!.metadata.cta).toBeUndefined();
    // Cheap-path: with nothing unclosed, the "after" count is never computed.
    expect(vi.mocked(listUnclosedDays)).toHaveBeenCalledTimes(1);
  });

  it('does NOT stamp the cta when the user is already subscribed', async () => {
    vi.mocked(listUnclosedDays)
      .mockResolvedValueOnce([{ plannedDate: '2026-06-10' }] as never)
      .mockResolvedValueOnce([] as never);
    vi.mocked(userHasPushSubscription).mockResolvedValue(true);
    yields([{ type: 'final', text: 'ok', goalId: 'g1' }]);
    await runChatTurn(makeJob() as never);
    expect(upserts[0]!.metadata.cta).toBeUndefined();
  });

  it('does NOT stamp the cta when VAPID is unconfigured (before-query short-circuited)', async () => {
    vi.mocked(vapidConfigured).mockReturnValue(false);
    yields([{ type: 'final', text: 'ok', goalId: 'g1' }]);
    await runChatTurn(makeJob() as never);
    expect(upserts[0]!.metadata.cta).toBeUndefined();
    expect(vi.mocked(listUnclosedDays)).not.toHaveBeenCalled();
  });

  it('stamps cta=plan_ready when the goal gains its first plan items this turn', async () => {
    // No comeback (unclosedBefore=0 → notify branch cheap-paths out) so plan_ready is reached.
    vi.mocked(listUnclosedDays).mockResolvedValueOnce([] as never);
    // countPlanItems: 0 before the run, >0 after (a mid-turn add_plan_item created the plan).
    vi.mocked(countPlanItems).mockReset().mockResolvedValueOnce(0 as never).mockResolvedValueOnce(1 as never);
    yields([{ type: 'final', text: 'Plan gotowy!', goalId: 'g1' }]);

    await runChatTurn(makeJob() as never);

    expect(upserts[0]!.metadata.cta).toBe('plan_ready');
    // The enriched final (carrying cta) is what got appended to the durable log.
    const finalEvent = appended.find((e) => e.type === 'final')!.payload as { cta?: string };
    expect(finalEvent.cta).toBe('plan_ready');
  });

  it('does NOT stamp plan_ready when a plan already existed (count was >0 before)', async () => {
    vi.mocked(listUnclosedDays).mockResolvedValueOnce([] as never);
    // A plan already exists: before>0, so the 0 -> >0 condition can't hold.
    vi.mocked(countPlanItems).mockReset().mockResolvedValue(2 as never);
    yields([{ type: 'final', text: 'ok', goalId: 'g1' }]);
    await runChatTurn(makeJob() as never);
    expect(upserts[0]!.metadata.cta).toBeUndefined();
  });

  it('carries form/citations/videos into both the reply metadata and the appended final', async () => {
    const form = { questions: [{ type: 'single_select', key: 'k', question: 'Q?', options: [] }] };
    const citations = [{ uri: 'https://example.test', title: 'Src' }];
    yields([{ type: 'final', text: 'Hej', form, citations, goalId: 'g1' } as never]);
    await runChatTurn(makeJob() as never);
    expect(upserts[0]!.metadata.form).toBeDefined();
    expect(upserts[0]!.metadata.citations).toBeDefined();
    const finalEvent = appended.find((e) => e.type === 'final')!.payload as { form?: unknown; citations?: unknown };
    expect(finalEvent.form).toBeDefined();
    expect(finalEvent.citations).toBeDefined();
  });

  it('describes newly-sent photos before the turn and threads them into runAgent', async () => {
    ownedPhotos.current = [{ id: 'p1', mime: 'image/jpeg', width: 100, height: 100 }];
    vi.mocked(describeNewPhoto).mockResolvedValue({ kind: 'form', indexNote: 'note', description: 'opis' } as never);
    yields([{ type: 'final', text: 'ok', goalId: 'g1' }]);
    await runChatTurn(
      makeJob({ payload: { message: 'zobacz', goalId: 'g1', photoIds: ['p1'] } }) as never,
    );
    // The photo was described (so the text turn has a description).
    expect(describeNewPhoto).toHaveBeenCalled();
    // The photo ref is threaded into runAgent.
    const input = vi.mocked(runAgent).mock.calls[0]![0];
    expect(input.photos).toEqual([{ id: 'p1', mime: 'image/jpeg' }]);
  });

  it('skips describing photos when over budget (mirrors the non-durable route gate)', async () => {
    // The describer spends tokens synchronously; an over-budget turn must not burn describer
    // spend before runAgent's own entry gate surfaces the give-up message.
    ownedPhotos.current = [{ id: 'p1', mime: 'image/jpeg', width: 100, height: 100 }];
    vi.mocked(assertLlmAllowed).mockResolvedValue('user');
    yields([{ type: 'final', text: 'ok', goalId: 'g1' }]);
    await runChatTurn(
      makeJob({ payload: { message: 'zobacz', goalId: 'g1', photoIds: ['p1'] } }) as never,
    );
    expect(describeNewPhoto).not.toHaveBeenCalled();
  });

  it('persists a Polish fallback reply (no cta) when a terminal error event escapes the loop', async () => {
    // Defense in depth: a comeback would otherwise qualify (before>0 → after 0), but an errored
    // turn must NOT stamp the cta, and must not leave an empty bubble. The error event is still
    // appended to the durable log.
    vi.mocked(listUnclosedDays).mockResolvedValueOnce([{ plannedDate: '2026-06-10' }] as never);
    vi.mocked(runAgent).mockImplementation(async function* () {
      yield { type: 'error', error: 'boom' } as never;
    });
    await runChatTurn(makeJob() as never);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.content).toBeTruthy(); // non-empty fallback
    expect(upserts[0]!.metadata.cta).toBeUndefined();
    // The error event reached the durable log; the "after" cta query never ran (errored).
    expect(appended.some((e) => e.type === 'error')).toBe(true);
    expect(vi.mocked(listUnclosedDays)).toHaveBeenCalledTimes(1);
  });

  it('watches an attached clip, emits the watch_clip chip, and threads the clip to runAgent', async () => {
    ownedClips.current = [{ id: 'c1', mime: 'video/mp4', durationSec: 9 }];
    clipOverview.current = { analyzable: false }; // not analyzable → no analyze nudge
    yields([{ type: 'final', text: 'Obejrzałem.', goalId: 'g1' }]);

    await runChatTurn(makeJob({ payload: { message: '', goalId: 'g1', clipId: 'c1' } }) as never);

    // The clip was watched (synchronous pre-turn) and the live stream shows a watch_clip chip.
    expect(watchClip).toHaveBeenCalledWith(expect.objectContaining({ clipId: 'c1', mime: 'video/mp4' }));
    const watchChip = appended.find((e) => e.type === 'tool_use' && (e.payload as { name?: string }).name === 'watch_clip');
    expect(watchChip).toBeDefined();
    // The clip ref is threaded into runAgent so the context builder injects the overview marker.
    const input = vi.mocked(runAgent).mock.calls[0]![0];
    expect(input.clip).toEqual({ id: 'c1', mime: 'video/mp4' });
  });

  it('nudges analyze_clip once when the overview is analyzable but no analysis landed; carries frames', async () => {
    ownedClips.current = [{ id: 'c1', mime: 'video/mp4', durationSec: 9 }];
    clipOverview.current = { analyzable: true };
    clipAnalyzed.current = false; // analyzable yet no analysis row → re-prompt once
    // First runAgent pass: a reply but no analyze_clip. Second pass (the nudge): the analyzed
    // reply with inline frames.
    let pass = 0;
    vi.mocked(runAgent).mockImplementation(async function* () {
      pass += 1;
      if (pass === 1) {
        yield { type: 'final', text: 'Spojrzałem.', goalId: 'g1' } as never;
      } else {
        yield { type: 'tool_use', toolUseId: 'a1', name: 'analyze_clip', input: {} } as never;
        yield {
          type: 'final',
          text: 'Łokcie na bok.',
          frames: [{ id: 'ph1', caption: 'łokcie na bok' }],
          goalId: 'g1',
        } as never;
      }
    });

    await runChatTurn(makeJob({ payload: { message: '', goalId: 'g1', clipId: 'c1' } }) as never);

    // runAgent ran twice (the watch + the analyze nudge).
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
    // The final reply + frames came from the nudge pass and reached both the reply metadata and
    // the appended enriched final (so the inline #frame survives a reload).
    expect(upserts[0]!.content).toBe('Łokcie na bok.');
    expect(upserts[0]!.metadata.frames).toEqual([{ id: 'ph1', caption: 'łokcie na bok' }]);
    const finalEvent = appended.find((e) => e.type === 'final')!.payload as { frames?: unknown };
    expect(finalEvent.frames).toEqual([{ id: 'ph1', caption: 'łokcie na bok' }]);
  });

  it('preserves the first reply when the clip-analysis nudge degenerates to an empty final (no clobber)', async () => {
    // The nudge runs a SECOND runAgent. If the weaker trainer calls analyze_clip but never
    // re-answers (empty terminal final), it must NOT clobber the first loop's good reply with ''
    // — that would persist a blank bubble and lose the real answer.
    ownedClips.current = [{ id: 'c1', mime: 'video/mp4', durationSec: 9 }];
    clipOverview.current = { analyzable: true };
    clipAnalyzed.current = false;
    let pass = 0;
    vi.mocked(runAgent).mockImplementation(async function* () {
      pass += 1;
      if (pass === 1) {
        yield { type: 'final', text: 'Pierwsza dobra odpowiedź.', goalId: 'g1' } as never;
      } else {
        yield { type: 'tool_use', toolUseId: 'a1', name: 'analyze_clip', input: {} } as never;
        yield { type: 'final', text: '', goalId: 'g1' } as never; // degenerate: no re-answer
      }
    });

    await runChatTurn(makeJob({ payload: { message: '', goalId: 'g1', clipId: 'c1' } }) as never);

    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2);
    // First reply preserved — not clobbered to '' and not replaced by the apology fallback.
    expect(upserts[0]!.content).toBe('Pierwsza dobra odpowiedź.');
  });

  it('skips the watch and the run when a clip turn is over budget; replies with the give-up message', async () => {
    ownedClips.current = [{ id: 'c1', mime: 'video/mp4', durationSec: 9 }];
    vi.mocked(assertLlmAllowed).mockResolvedValue('user');
    yields([{ type: 'final', text: 'should not run', goalId: 'g1' }]);

    await runChatTurn(makeJob({ payload: { message: '', goalId: 'g1', clipId: 'c1' } }) as never);

    expect(watchClip).not.toHaveBeenCalled();
    expect(vi.mocked(runAgent)).not.toHaveBeenCalled();
    // The reply is the coach-voice budget message, not the (unrun) agent output.
    expect(upserts[0]!.content).not.toBe('should not run');
    expect(upserts[0]!.content.length).toBeGreaterThan(0);
  });

  it('persists a Polish fallback reply (no cta) when the turn is aborted and yields no final (TURN_MAX_MS)', async () => {
    // The TURN_MAX_MS watchdog aborts the loop, which returns WITHOUT a `final` (the one give-up
    // path that yields none). The runner marks the job failed; runChatTurn must NOT persist the
    // default-empty reply — that surfaces as a blank assistant bubble on reload (the prod bug).
    // It falls back to the same graceful apology the `error`-event path uses, and suppresses CTAs.
    vi.mocked(listUnclosedDays).mockResolvedValueOnce([{ plannedDate: '2026-06-10' }] as never);
    yields([
      { type: 'tool_use', toolUseId: 't1', name: 'get_plan_item', input: {} },
      { type: 'tool_result', toolUseId: 't1', name: 'get_plan_item', result: { ok: true } },
      // no `final` — the turn was aborted mid-run by the watchdog
    ]);

    await runChatTurn(makeJob() as never);

    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.content).toBeTruthy(); // non-empty fallback, NOT the empty bubble
    expect(upserts[0]!.content).not.toBe('');
    expect(upserts[0]!.metadata.cta).toBeUndefined(); // errored suppresses the comeback cta
  });

  it('persists the partial-progress reply + plan_ready cta when an aborted turn landed plan writes', async () => {
    // The O2 empty-args incident: the watchdog killed the turn AFTER most of the plan was
    // written (set_plan_day upserts commit independently). The plan exists — the generic
    // apology over a working plan misleads. The fallback must detect the plan growth
    // (planCountBefore 0 → >0), persist the partial-progress copy instead, and still hand
    // the user off to /today via plan_ready despite the errored turn.
    vi.mocked(listUnclosedDays).mockResolvedValueOnce([] as never);
    vi.mocked(countPlanItems)
      .mockReset()
      .mockResolvedValueOnce(0 as never) // before the run
      .mockResolvedValue(6 as never); // after the abort (and the plan_ready re-count)
    yields([
      { type: 'tool_use', toolUseId: 't1', name: 'set_plan_day', input: { target: '2026-07-06' } },
      { type: 'tool_result', toolUseId: 't1', name: 'set_plan_day', result: { ok: true } },
      // no `final` — TURN_MAX_MS aborted the loop mid-plan
    ]);

    await runChatTurn(makeJob() as never);

    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.content).toBe('Część zmian w planie udało mi się zapisać (mock).');
    expect(upserts[0]!.metadata.cta).toBe('plan_ready');
    const finalEvent = appended.find((e) => e.type === 'final')!.payload as { cta?: string };
    expect(finalEvent.cta).toBe('plan_ready');
  });

  it('persists the goal-saved reply when an aborted turn created the goal but landed no plan (the O1 shape)', async () => {
    // Onboarding: create_goal succeeded, then the plan build burned out and the watchdog
    // killed the turn without a final. The goal is real saved state — the fallback must say
    // so ("cel jest już zapisany") instead of the generic apology over silent success.
    // No plan landed → no plan_ready CTA.
    vi.mocked(listUnclosedDays).mockResolvedValueOnce([] as never);
    yields([
      { type: 'tool_use', toolUseId: 't1', name: 'create_goal', input: { name: 'OAP' } },
      { type: 'tool_result', toolUseId: 't1', name: 'create_goal', result: { ok: true, goal_id: 'g-new' } },
      // no `final` — TURN_MAX_MS aborted before any set_plan_day landed
    ]);

    await runChatTurn(makeJob({ goalId: null, payload: { message: 'mój cel', goalId: null } }) as never);

    expect(upserts[0]!.content).toBe('Twój cel jest już zapisany (mock).');
    expect(upserts[0]!.metadata.cta).toBeUndefined();
  });

  it('detects partial progress from UPDATE-only plan writes (row count unchanged) on an aborted turn', async () => {
    // set_plan_day is an upsert: a steady-state "popraw mój plan" turn can land real writes by
    // UPDATING existing days, growing the row count by zero. Partial detection keys on the
    // tool_result event stream, not a count delta, so these still get the partial-progress
    // reply — but NOT plan_ready (the plan is not new: planCountBefore > 0).
    vi.mocked(listUnclosedDays).mockResolvedValueOnce([] as never);
    vi.mocked(countPlanItems).mockReset().mockResolvedValue(6 as never); // existed before, unchanged after
    yields([
      { type: 'tool_use', toolUseId: 't1', name: 'set_plan_day', input: { target: '2026-07-06' } },
      { type: 'tool_result', toolUseId: 't1', name: 'set_plan_day', result: { ok: true } },
      // no `final` — TURN_MAX_MS aborted the loop mid-edit
    ]);

    await runChatTurn(makeJob() as never);

    expect(upserts[0]!.content).toBe('Część zmian w planie udało mi się zapisać (mock).');
    expect(upserts[0]!.metadata.cta).toBeUndefined();
  });

  it('persists the fallback (not a blank bubble) when the turn yields an EMPTY final (swallowed mid-stream abort)', async () => {
    // The OpenAI/OpenRouter SDK swallows a mid-stream abort and ends the stream cleanly, so the
    // loop can emit a terminal `final` with empty partial text rather than no final at all. A
    // `sawFinal`-only guard would miss this (a final WAS seen); the content check catches it so the
    // reload never shows the empty bubble.
    vi.mocked(listUnclosedDays).mockResolvedValueOnce([{ plannedDate: '2026-06-10' }] as never);
    yields([
      { type: 'tool_use', toolUseId: 't1', name: 'get_plan_item', input: {} },
      { type: 'tool_result', toolUseId: 't1', name: 'get_plan_item', result: { ok: true } },
      { type: 'final', text: '', goalId: 'g1' }, // empty terminal final from a truncated stream
    ]);

    await runChatTurn(makeJob() as never);

    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.content.trim()).toBeTruthy(); // fallback, NOT ''
    expect(upserts[0]!.metadata.cta).toBeUndefined();
  });

  it('keeps a form-only reply (empty text + a form) — does NOT treat it as a blank bubble', async () => {
    // Guards the `&& !finalForm` half of the content check: a legit form-only reply can carry empty
    // text, and must be persisted as-is (form intact) rather than clobbered by the apology fallback.
    const form = { questions: [{ type: 'single_select', key: 'k', question: 'Q?', options: [] }] };
    yields([{ type: 'final', text: '', form, goalId: 'g1' } as never]);

    await runChatTurn(makeJob() as never);

    expect(upserts[0]!.metadata.form).toBeDefined(); // the form reply survived
    expect(upserts[0]!.content).toBe(''); // empty text is fine when a form makes it a real reply
  });

  it('does not re-run the nudge when the clip already has an analysis', async () => {
    // The overview said analyzable, but a clip_analysis row already exists this turn → the
    // safety-net re-prompt must NOT fire. runAgent runs exactly once (the first turn only).
    ownedClips.current = [{ id: 'c1', mime: 'video/mp4', durationSec: 9 }];
    clipOverview.current = { analyzable: true };
    clipAnalyzed.current = true; // analysis already landed → no nudge
    yields([{ type: 'final', text: 'Przeanalizowane.', goalId: 'g1' }]);

    await runChatTurn(makeJob({ payload: { message: '', goalId: 'g1', clipId: 'c1' } }) as never);

    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(1);
    expect(upserts[0]!.content).toBe('Przeanalizowane.');
  });

  it('degrades gracefully when watchClip fails: the turn still completes and the reply persists', async () => {
    // A watch failure (Files API down) is caught and logged; clipOverview stays null, so no nudge
    // fires and the turn runs to a normal reply. No throw escapes the handler.
    ownedClips.current = [{ id: 'c1', mime: 'video/mp4', durationSec: 9 }];
    vi.mocked(watchClip).mockRejectedValueOnce(new Error('files api down'));
    yields([{ type: 'final', text: 'Obejrzałem mimo wszystko.', goalId: 'g1' }]);

    await expect(
      runChatTurn(makeJob({ payload: { message: '', goalId: 'g1', clipId: 'c1' } }) as never),
    ).resolves.toBeUndefined();

    expect(watchClip).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(1);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.content).toBe('Obejrzałem mimo wszystko.');
  });

  it('does NOT stamp enable_notifications on a partial reconcile (some days still unclosed)', async () => {
    // before=3, after=1: the comeback is only partially reconciled, so no notify cta.
    vi.mocked(listUnclosedDays)
      .mockResolvedValueOnce([
        { plannedDate: '2026-06-10' },
        { plannedDate: '2026-06-11' },
        { plannedDate: '2026-06-12' },
      ] as never)
      .mockResolvedValueOnce([{ plannedDate: '2026-06-12' }] as never);
    yields([{ type: 'final', text: 'Nadrobiłeś część.', goalId: 'g1' }]);

    await runChatTurn(makeJob() as never);

    expect(upserts[0]!.metadata.cta).toBeUndefined();
  });

  it('does NOT stamp the cta when the notify prompt is muted', async () => {
    // before>0, after===0, VAPID configured, not subscribed — but muted → no cta.
    vi.mocked(listUnclosedDays)
      .mockResolvedValueOnce([{ plannedDate: '2026-06-10' }] as never)
      .mockResolvedValueOnce([] as never);
    vi.mocked(isNotifyPromptMuted).mockResolvedValue(true);
    yields([{ type: 'final', text: 'ok', goalId: 'g1' }]);

    await runChatTurn(makeJob() as never);

    expect(upserts[0]!.metadata.cta).toBeUndefined();
  });

  it('scopes the unclosed-days check to the payload goal', async () => {
    // Both the before- and after-run listUnclosedDays reads are scoped to the job payload's goal.
    vi.mocked(listUnclosedDays)
      .mockResolvedValueOnce([{ plannedDate: '2026-06-10' }] as never)
      .mockResolvedValueOnce([] as never);
    yields([{ type: 'final', text: 'ok', goalId: 'g1' }]);

    await runChatTurn(makeJob({ goalId: 'g-scope', payload: { message: 'cześć', goalId: 'g-scope' } }) as never);

    expect(vi.mocked(listUnclosedDays).mock.calls[0]![0]).toBe('g-scope');
    expect(vi.mocked(listUnclosedDays).mock.calls[1]![0]).toBe('g-scope');
  });

  it('does NOT stamp plan_ready when the plan count stays 0 (no plan produced)', async () => {
    // No comeback (unclosedBefore=0) so the plan_ready branch is reached, but the count is 0 both
    // before AND after → the 0 -> >0 condition can't hold.
    vi.mocked(listUnclosedDays).mockResolvedValueOnce([] as never);
    vi.mocked(countPlanItems).mockReset().mockResolvedValue(0 as never);
    yields([{ type: 'final', text: 'ok', goalId: 'g1' }]);

    await runChatTurn(makeJob() as never);

    expect(upserts[0]!.metadata.cta).toBeUndefined();
  });

  it('merges a cta with a form on one reply', async () => {
    // A fully-reconciled comeback whose final also carries a form → the persisted reply metadata
    // carries BOTH the form and the enable_notifications cta.
    vi.mocked(listUnclosedDays)
      .mockResolvedValueOnce([{ plannedDate: '2026-06-10' }] as never)
      .mockResolvedValueOnce([] as never);
    const form = { questions: [{ type: 'single_select', key: 'k', question: 'Q?', options: [] }] };
    yields([{ type: 'final', text: 'Hej', form, goalId: 'g1' } as never]);

    await runChatTurn(makeJob() as never);

    expect(upserts[0]!.metadata.cta).toBe('enable_notifications');
    expect(upserts[0]!.metadata.form).toBeDefined();
  });

  it('falls back to the start-of-turn goal when the final carries no goalId', async () => {
    // An early/terminal path may emit a final without a goal. The reply is still stamped with the
    // start-of-turn goal (payload.goalId).
    yields([{ type: 'final', text: 'ok', goalId: undefined } as never]);
    await runChatTurn(makeJob() as never);
    expect(upserts[0]!.goalId).toBe('g1');
  });

  it('propagates a throw from runAgent (so dispatchJob marks failed) — no reply written', async () => {
    vi.mocked(runAgent).mockImplementation(async function* () {
      yield { type: 'tool_use', toolUseId: 't1', name: 'x', input: {} } as never;
      throw new Error('boom');
    });
    await expect(runChatTurn(makeJob() as never)).rejects.toThrow('boom');
    // No assistant row was upserted on the failed turn.
    expect(upserts).toHaveLength(0);
  });
});
