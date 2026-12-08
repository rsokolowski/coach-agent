import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AgentEvent } from '@/server/agent/types';

// The comeback opener as a durable, advisory-lock-SERIALIZED, BACKGROUND turn (spec phase 6).
// runComebackTurn reproduces the reconcile route's agent-execution + persist logic against
// durable primitives, with NO user message/row: the coach speaks first, so it loads the FULL
// recent history (no drop-newest) and passes the synthetic opener prompt as userMessage. The
// reply is written source='proactive' (the proactive poller delivers it). Everything is mocked
// at the module boundary — no real DB/LLM.

const appended: { jobId: string; attempt: number; type: string; payload: unknown }[] = [];
const upserts: Array<{
  turnId: string;
  userId: string;
  goalId: string | null;
  content: string;
  metadata: Record<string, unknown>;
  source?: string;
}> = [];
const touched: string[] = [];

vi.mock('@/server/agent/loop', () => ({ runAgent: vi.fn() }));

vi.mock('@/server/db/queries', () => ({
  appendJobEvent: vi.fn((jobId: string, attempt: number, type: string, payload: unknown) => {
    appended.push({ jobId, attempt, type, payload });
    return Promise.resolve();
  }),
  upsertAssistantTurnMessage: vi.fn(
    (a: {
      turnId: string;
      userId: string;
      goalId: string | null;
      content: string;
      metadata: Record<string, unknown>;
      source?: string;
    }) => {
      upserts.push(a);
      return Promise.resolve();
    },
  ),
  touchGoalActivity: vi.fn((goalId: string) => {
    touched.push(goalId);
    return Promise.resolve();
  }),
  getActiveGoal: vi.fn(),
  listRecentChatMessages: vi.fn(),
  listUnclosedDays: vi.fn(),
}));

// Keep the real prompt builders so the test exercises the resume-vs-comeback selection and the
// prompt content (earliest date, distinct count, goal name).

import { runComebackTurn } from '@/server/jobs/handlers/comeback-turn';
import { runAgent } from '@/server/agent/loop';
import {
  getActiveGoal,
  listRecentChatMessages,
  listUnclosedDays,
} from '@/server/db/queries';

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
    id: 'job-cb',
    userId: 'u1',
    goalId: 'g1',
    type: 'comeback_turn',
    payload: { role: 'comeback_opener', resume: false, goalId: 'g1' },
    attempt: 2,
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
  touched.length = 0;
  vi.mocked(getActiveGoal).mockResolvedValue({ id: 'g1', name: 'Mój cel' } as never);
  vi.mocked(listUnclosedDays).mockResolvedValue([
    { plannedDate: '2026-06-09' } as never,
    { plannedDate: '2026-06-10' } as never,
    { plannedDate: '2026-06-10' } as never,
  ]);
  vi.mocked(listRecentChatMessages).mockResolvedValue([]);
  yields([{ type: 'final', text: 'Cześć, co się działo?', goalId: 'g1' } as never]);
});

describe('runComebackTurn', () => {
  it('writes nothing when the active goal changed/cleared since enqueue', async () => {
    vi.mocked(getActiveGoal).mockResolvedValue({ id: 'g2', name: 'Inny cel' } as never);
    await runComebackTurn(makeJob() as never);
    expect(vi.mocked(runAgent)).not.toHaveBeenCalled();
    expect(upserts).toHaveLength(0);
    expect(appended).toHaveLength(0);
  });

  it('writes nothing when there is no active goal', async () => {
    vi.mocked(getActiveGoal).mockResolvedValue(null as never);
    await runComebackTurn(makeJob() as never);
    expect(vi.mocked(runAgent)).not.toHaveBeenCalled();
    expect(upserts).toHaveLength(0);
  });

  it('writes nothing when the unclosed-days banner went stale (zero at run time)', async () => {
    vi.mocked(listUnclosedDays).mockResolvedValue([]);
    await runComebackTurn(makeJob() as never);
    expect(vi.mocked(runAgent)).not.toHaveBeenCalled();
    expect(upserts).toHaveLength(0);
  });

  it('runs the comeback opener and passes full history (no drop-newest), invocationContext chat', async () => {
    // newest-first from the DB; the handler reverses to oldest-first and keeps ALL of it (the
    // opener has no user message of its own to drop).
    vi.mocked(listRecentChatMessages).mockResolvedValue([
      { role: 'assistant', content: 'b', metadata: null, createdAt: new Date() } as never,
      { role: 'user', content: 'a', metadata: null, createdAt: new Date() } as never,
    ]);
    await runComebackTurn(makeJob() as never);
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(1);
    const input = vi.mocked(runAgent).mock.calls[0]![0] as {
      userMessage: string;
      invocationContext: string;
      activeGoalId: string;
      jobId: string;
      recentMessages: Array<{ role: string; content: string }>;
    };
    expect(input.invocationContext).toBe('chat');
    expect(input.activeGoalId).toBe('g1');
    expect(input.jobId).toBe('job-cb');
    // Comeback (non-resume) opener: goal-agnostic, names neither the goal; carries the distinct
    // count + earliest date.
    expect(input.userMessage).toContain('2026-06-09'); // earliest unclosed
    expect(input.userMessage).toContain('Macie 2 '); // 2 distinct dates
    expect(input.userMessage).not.toContain('Mój cel'); // comeback opener does not name the goal
    // FULL history reversed to oldest-first — both messages survive (no drop-newest).
    expect(input.recentMessages.map((m) => m.content)).toEqual(['a', 'b']);
  });

  it('selects the resume opener (names the goal) when payload.resume is true', async () => {
    await runComebackTurn(
      makeJob({ payload: { role: 'comeback_opener', resume: true, goalId: 'g1' } }) as never,
    );
    const input = vi.mocked(runAgent).mock.calls[0]![0] as { userMessage: string };
    expect(input.userMessage).toContain('Mój cel'); // resume opener names the active goal
    expect(input.userMessage).toContain('2026-06-09');
  });

  it('on final, upserts the reply with turn_id, source=proactive, kind=comeback_opener', async () => {
    yields([
      { type: 'tool_use', toolUseId: 't1', name: 'send_user_message', input: {} },
      { type: 'final', text: 'Cześć, co się działo?', goalId: 'g1' },
    ] as never);
    await runComebackTurn(makeJob() as never);
    // Non-final events appended under job.attempt; final re-appended enriched.
    const types = appended.map((e) => e.type);
    expect(types).toEqual(['tool_use', 'final']);
    for (const e of appended) expect(e.attempt).toBe(2);

    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toMatchObject({
      turnId: 'job-cb',
      userId: 'u1',
      goalId: 'g1',
      content: 'Cześć, co się działo?',
      source: 'proactive',
    });
    expect(upserts[0]!.metadata).toMatchObject({ kind: 'comeback_opener' });
    expect(touched).toEqual(['g1']);
  });

  it('carries form/citations/videos/frames into the reply metadata when present', async () => {
    const form = { questions: [{ type: 'single_select', key: 'co', question: 'Co?', options: [] }] };
    yields([
      { type: 'final', text: 'Cześć', form, citations: [{ url: 'x' }], videos: [], frames: [], goalId: 'g1' },
    ] as never);
    await runComebackTurn(makeJob() as never);
    expect(upserts[0]!.metadata).toMatchObject({
      kind: 'comeback_opener',
      form,
      citations: [{ url: 'x' }],
      videos: [],
      frames: [],
    });
  });

  it('uses the goal the loop reports at end of turn for the reply row', async () => {
    yields([{ type: 'final', text: 'Cześć', goalId: 'g-new' } as never]);
    await runComebackTurn(makeJob() as never);
    expect(upserts[0]!.goalId).toBe('g-new');
  });

  it('writes nothing when the final has no text AND no form (empty/errored)', async () => {
    yields([{ type: 'final', text: '   ', goalId: 'g1' } as never]);
    await runComebackTurn(makeJob() as never);
    expect(upserts).toHaveLength(0);
  });

  it('persists a form-only opener (empty text, form present)', async () => {
    const form = { questions: [{ type: 'single_select', key: 'co', question: 'Co?', options: [] }] };
    yields([{ type: 'final', text: '', form, goalId: 'g1' } as never]);
    await runComebackTurn(makeJob() as never);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.metadata).toMatchObject({ kind: 'comeback_opener', form });
  });

  it('writes nothing when the turn yields only an error event (no final)', async () => {
    yields([{ type: 'error', error: 'max iterations' } as never]);
    await runComebackTurn(makeJob() as never);
    expect(upserts).toHaveLength(0);
    // the error event is still appended to the durable log
    expect(appended.map((e) => e.type)).toEqual(['error']);
  });
});
