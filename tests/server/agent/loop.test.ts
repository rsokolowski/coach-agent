import { describe, it, expect, vi, beforeEach } from 'vitest';
import type {
  LlmAssistantMessage,
  LlmProvider,
  LlmStreamEvent,
  LlmToolCall,
} from '@/server/llm/provider';

// Mock the provider registry BEFORE importing loop. The loop calls getProvider()
// once per turn and getTrainerThinkingLevel() once per run.
const getProvider = vi.fn<() => LlmProvider>();
vi.mock('@/server/llm/registry', () => ({
  getProvider: () => getProvider(),
  getTrainerThinkingLevel: () => 'minimal',
}));

const recordLlmCall = vi.fn().mockResolvedValue(undefined);
vi.mock('@/server/llm/cost', () => ({
  recordLlmCall: (...args: unknown[]) => recordLlmCall(...args),
}));

const auditValues = vi.fn(async () => undefined);
vi.mock('@/server/db/client', () => ({
  db: { insert: () => ({ values: auditValues }) },
}));

// The loop only calls buildInitialMessages/buildSystemInstruction from context; stub
// them so the test never touches the DB-backed preamble builder.
// IMPORTANT: return a FRESH array per call. The loop mutates the array it gets back
// (messages.push(...)); a shared mockResolvedValue([]) instance would accumulate across
// every runAgent in the suite and leak message history between tests.
vi.mock('@/server/agent/context', () => ({
  buildInitialMessages: vi.fn(async () => []),
  buildSystemInstruction: vi.fn().mockResolvedValue('sys'),
}));

vi.mock('@/server/llm/budget', () => ({
  assertLlmAllowed: vi.fn().mockResolvedValue(null),
}));

// Gating is DB-backed (getSelectedGoal + goalHasLoggedTraining); stub it wide open so
// the fixture catalog below reaches the provider unfiltered.
vi.mock('@/server/agent/gating', () => ({
  resolveTurnGating: vi.fn().mockResolvedValue({
    onboarding: true,
    includeCreateGoal: true,
    includeReviseGoal: true,
    includeCompleteGoal: true,
  }),
}));

// The loop re-queries getActiveGoal after a successful create_goal to refresh the
// in-turn activeGoalId. Mocked so the loop never touches the DB.
const getActiveGoal = vi.fn<() => Promise<{ id: string } | null>>().mockResolvedValue(null);
vi.mock('@/server/db/queries', () => ({
  getActiveGoal: () => getActiveGoal(),
}));

// Replace the tool catalog with a tiny fixture set so the loop runs without the real
// 20 tools (which would pull DB/fs). `echo` mirrors the real echo tool; `cited` returns
// a result carrying a `citations` array to exercise the loop's collectCitations folding.
// vi.hoisted lifts the fixtures above the (hoisted) vi.mock factory below.
const planItemCtx = vi.hoisted(() => ({ value: undefined as undefined | { activeGoalId?: string } }));
const toolFixtures = vi.hoisted(() => [
  { name: 'echo', description: 'echo', parameters: { type: 'OBJECT' }, execute: async (i: unknown) => ({ echoed: (i as { message?: string }).message }) },
  { name: 'cited', description: 'cites', parameters: { type: 'OBJECT' }, execute: async () => ({ ok: true, citations: [{ uri: 'https://src/a', title: 'A' }, { uri: 'https://src/b' }] }) },
  // Returns a result carrying a `videos` array (mirrors fetch_exercise_videos) to
  // exercise the loop's collectVideos folding + dedup by slug.
  { name: 'videoed', description: 'fetches videos', parameters: { type: 'OBJECT' }, execute: async () => ({ results: [], videos: [{ slug: 'pull-up', namePl: 'podciąganie', videoId: 'abc12345678', startSec: 42, title: 'T', author: 'A' }, { slug: 'pull-up', namePl: 'podciąganie', videoId: 'def45678901', startSec: 99, title: 'dup', author: 'A' }, { slug: 'dips', namePl: 'dipy', videoId: 'xyz98765432', startSec: 0, title: 'T2', author: 'B' }] }) },
  // Always returns an {error} result — exercises the loop's repeated-failure guard.
  { name: 'failing', description: 'always errors', parameters: { type: 'OBJECT' }, execute: async () => ({ error: 'validation failed' }) },
  { name: 'create_goal', description: 'creates a goal', parameters: { type: 'OBJECT' }, execute: async () => ({ ok: true, goal_id: 'g-new' }) },
  // Real write tool (in the loop's WRITE_TOOLS set). Mirrors set_plan_day: throws a real
  // ZodError on empty/structurally-broken args (the DeepSeek set_plan_day({}) bug), records
  // the ctx + returns {ok} on a valid call. Exercises ZodError formatting, first-failure
  // forgiveness, the graceful terminal, and the activeGoalId refresh — all on one realistic tool.
  { name: 'set_plan_day', description: 'adds a plan item', parameters: { type: 'OBJECT' }, execute: async (i: unknown, ctx: { activeGoalId?: string }) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { z } = require('zod');
    z.object({ date: z.string(), type: z.enum(['work', 'rest']), planned: z.object({}).passthrough() }).parse(i);
    planItemCtx.value = ctx;
    return { ok: true };
  } },
  // Second WRITE tool (in the loop's WRITE_TOOLS set) that always succeeds — exercises the
  // rule that an UNRELATED tool's success must not forgive another tool's empty-args storm.
  { name: 'append_note', description: 'appends a note', parameters: { type: 'OBJECT' }, execute: async () => ({ ok: true }) },
  { name: 'send_user_message', description: 'send', parameters: { type: 'OBJECT' }, execute: async () => ({ ok: true }) },
]);
vi.mock('@/server/agent/tools', () => ({
  neutralTools: () => toolFixtures.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
  toolByName: new Map(toolFixtures.map((t) => [t.name, t])),
}));

import { runAgent, collectClipFrames, ACTIVITY_THROTTLE_MS, TRAINER_BUDGET_MESSAGE, TRAINER_REPEATED_ERROR_MESSAGE, TRAINER_PLAN_RECOVERY_MESSAGE, TRAINER_PARTIAL_PLAN_MESSAGE, TRAINER_GOAL_SAVED_MESSAGE, TRAINER_BUSY_MESSAGE } from '@/server/agent/loop';
import { assertLlmAllowed } from '@/server/llm/budget';
import type { AgentEvent, InlineFrameRef } from '@/server/agent/types';

// Build a fake provider whose streamTurn yields a different scripted sequence of
// neutral LlmStreamEvents per iteration (driven by a call counter).
function scriptedProvider(scripts: LlmStreamEvent[][], modelId = 'test-model'): LlmProvider {
  let call = 0;
  return {
    name: 'mock',
    modelId,
    async *streamTurn(): AsyncIterable<LlmStreamEvent> {
      const script = scripts[call++] ?? [];
      for (const ev of script) yield ev;
    },
  };
}

// A provider whose streamTurn THROWS for its first `throwsBeforeSuccess` calls (simulating an
// upstream 429/5xx raised before any token) and then yields `successScript`. With Infinity it
// never recovers — exercises the loop's graceful-final path.
function throwingProvider(opts: {
  throwsBeforeSuccess: number;
  error: unknown;
  successScript?: LlmStreamEvent[];
  modelId?: string;
}): LlmProvider {
  let call = 0;
  return {
    name: 'mock',
    modelId: opts.modelId ?? 'test-model',
    async *streamTurn(): AsyncIterable<LlmStreamEvent> {
      const n = call++;
      if (n < opts.throwsBeforeSuccess) throw opts.error;
      for (const ev of opts.successScript ?? []) yield ev;
    },
  };
}

function turn(over: Partial<LlmAssistantMessage> = {}): LlmStreamEvent {
  return {
    type: 'turn',
    assistant: { role: 'assistant', text: '', toolCalls: [], providerState: undefined, ...over },
  };
}

function usage(inTokens = 5, outTokens = 2): LlmStreamEvent {
  return { type: 'usage', inTokens, outTokens, cachedInTokens: 0 };
}

async function collect(gen: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

function sendCall(args: { text: string; form?: unknown; has_form?: boolean }, id = 'fc_send') {
  // Default has_form from the presence of a non-empty form so existing call sites
  // (which predate the has_form contract) keep producing valid send payloads.
  const has_form = args.has_form ?? (args.form != null);
  return turn({ toolCalls: [{ id, name: 'send_user_message', args: { has_form, ...args } }] });
}

beforeEach(() => {
  getProvider.mockReset();
  recordLlmCall.mockReset().mockResolvedValue(undefined);
  auditValues.mockReset().mockResolvedValue(undefined);
  vi.mocked(assertLlmAllowed).mockReset().mockResolvedValue(null);
  getActiveGoal.mockReset().mockResolvedValue(null);
  planItemCtx.value = undefined;
});

describe('runAgent', () => {
  it('chat: a valid send_user_message becomes the final event (text + form)', async () => {
    getProvider.mockReturnValue(scriptedProvider([[
      usage(),
      sendCall({ text: 'Cześć Janku!', form: { questions: [{ type: 'boolean', key: 'ok', question: 'OK?' }] } }),
    ]]));
    const events = await collect(runAgent({ userId: 'u1', userMessage: 'Cześć', recentMessages: [], invocationContext: 'chat' }));
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe('Cześć Janku!');
    expect(final && final.type === 'final' && final.form).toEqual({ questions: [{ type: 'boolean', key: 'ok', question: 'OK?' }] });
    // send is terminal — never surfaced as a tool chip
    expect(events.some((e) => e.type === 'tool_use' && e.name === 'send_user_message')).toBe(false);
  });

  it('chat: an invalid form on send_user_message yields a tool error and lets the model retry', async () => {
    getProvider.mockReturnValue(scriptedProvider([
      [usage(), sendCall({ text: 'x', form: { questions: [] } })],          // invalid: empty questions
      [usage(), sendCall({ text: 'Poprawione.' }, 'fc_send2')],             // retry: plain text
    ]));
    const events = await collect(runAgent({ userId: 'u1', userMessage: 'cześć', recentMessages: [], invocationContext: 'chat' }));
    const errResult = events.find((e) => e.type === 'tool_result' && e.name === 'send_user_message');
    expect(errResult && errResult.type === 'tool_result' && (errResult.result as { error?: string }).error).toBeTruthy();
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe('Poprawione.');
  });

  // F6: a malformed send_user_message must render SOFT (transient) on its first failure — like a
  // write tool's forgiven first failure — instead of a hard "Błąd" chip, since the model retries.
  it('chat: a malformed send_user_message marks its first failure transient (soft chip)', async () => {
    getProvider.mockReturnValue(scriptedProvider([
      [usage(), sendCall({ text: 'x', form: { questions: [] } })],          // invalid: empty questions
      [usage(), sendCall({ text: 'Poprawione.' }, 'fc_send2')],             // retry: plain text
    ]));
    const events = await collect(runAgent({ userId: 'u1', userMessage: 'cześć', recentMessages: [], invocationContext: 'chat' }));
    const errResult = events.find((e) => e.type === 'tool_result' && e.name === 'send_user_message');
    expect(errResult && errResult.type === 'tool_result' && errResult.transient).toBe(true);
  });

  // F6: the empty-args no-op stays REJECTED (we never coerce {} into a fake reply) — but its first
  // failure is still soft. Here the model never recovers, so the loop surfaces an error result for
  // each empty-args call and finalizes via the repeated-error terminal — it must NOT fabricate a reply.
  it('chat: empty-args send_user_message is rejected (never fabricated) but its first chip is soft', async () => {
    const empty: LlmToolCall = { id: 'e1', name: 'send_user_message', args: {} };
    getProvider.mockReturnValue(scriptedProvider([
      [usage(), turn({ toolCalls: [empty] })],   // {} → invalid (no text/has_form); first = soft
      [usage(), turn({ toolCalls: [empty] })],   // identical retry → hard
      [usage(), turn({ toolCalls: [empty] })],   // identical retry → trips the cap
    ]));
    const events = await collect(runAgent({ userId: 'u1', userMessage: 'cześć', recentMessages: [], invocationContext: 'chat' }));
    const results = events.filter((e) => e.type === 'tool_result' && e.name === 'send_user_message');
    // every empty-args call is surfaced as an error result (rejected, not coerced into a reply)
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((e) => e.type === 'tool_result' && (e.result as { error?: string }).error)).toBe(true);
    // first failure soft, a later identical one hard
    expect(results[0] && results[0].type === 'tool_result' && results[0].transient).toBe(true);
    expect(results.some((e) => e.type === 'tool_result' && e.transient !== true)).toBe(true);
    // the loop ends on the repeated-error terminal — NOT a fabricated user-facing reply
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe(TRAINER_REPEATED_ERROR_MESSAGE);
  });

  it('chat: a silent turn (no send) re-prompts once, then falls back to trailing text', async () => {
    getProvider.mockReturnValue(scriptedProvider([
      [usage(), turn({ text: 'Doprecyzujmy:' })],          // stop, no send → nudge + retry
      [usage(), turn({ text: 'Nadal bez send.' })],        // still no send → fallback to this text
    ]));
    const events = await collect(runAgent({ userId: 'u1', userMessage: 'cześć', recentMessages: [], invocationContext: 'chat' }));
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe('Nadal bez send.');
  });

  it('chat: a silent turn that sends after the nudge uses the sent message', async () => {
    getProvider.mockReturnValue(scriptedProvider([
      [usage(), turn({ text: 'Doprecyzujmy:' })],                        // nudge
      [usage(), sendCall({ text: 'Oto pytania.' }, 'fc_send3')],         // recovers
    ]));
    const events = await collect(runAgent({ userId: 'u1', userMessage: 'cześć', recentMessages: [], invocationContext: 'chat' }));
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe('Oto pytania.');
  });

  it('job: a no-tool-call turn yields the trailing text as final (no send required)', async () => {
    getProvider.mockReturnValue(scriptedProvider([[usage(), turn({ text: 'Podsumowanie dnia.' })]]));
    const events = await collect(runAgent({ userId: 'u1', userMessage: 'zamykasz dzień 2026-06-19', recentMessages: [], invocationContext: 'close_day' }));
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe('Podsumowanie dnia.');
  });

  it('records the call with the provider modelId', async () => {
    getProvider.mockReturnValue(
      scriptedProvider([[usage(7, 3), turn({ text: 'ok' })]], 'gemini-3.5-flash'),
    );

    await collect(runAgent({ userId: 'u1', userMessage: 'hi', recentMessages: [] }));

    expect(recordLlmCall).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1', model: 'gemini-3.5-flash', inTokens: 7, outTokens: 3 }),
    );
  });

  it('executes a function call via toolByName, audits it, and continues the loop', async () => {
    const call: LlmToolCall = { id: 'c1', name: 'echo', args: { message: 'ping' } };
    getProvider.mockReturnValue(
      scriptedProvider([
        [usage(10, 5), turn({ toolCalls: [call] })],
        [usage(12, 2), sendCall({ text: 'pong' })],
      ]),
    );

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'hi', recentMessages: [], invocationContext: 'chat' }),
    );

    const toolUse = events.find((e) => e.type === 'tool_use');
    expect(toolUse && toolUse.type === 'tool_use' && toolUse.name).toBe('echo');
    expect(toolUse && toolUse.type === 'tool_use' && toolUse.toolUseId).toBe('c1');

    const toolResult = events.find((e) => e.type === 'tool_result');
    expect(toolResult && toolResult.type === 'tool_result' && toolResult.result).toEqual({ echoed: 'ping' });

    // The tool call is audited to agentAudit.
    expect(auditValues).toHaveBeenCalledTimes(1);
    expect(auditValues).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1', tool: 'echo', input: { message: 'ping' } }),
    );

    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe('pong');
  });

  it('does not fail the turn when the agent_audit insert throws (bookkeeping is fail-safe)', async () => {
    // A transient DB blip on the audit insert must never fail the turn: the tool already ran,
    // so a bookkeeping failure is the wrong failure direction. The loop logs and continues.
    auditValues.mockRejectedValueOnce(new Error('db down'));
    const call: LlmToolCall = { id: 'c1', name: 'echo', args: { message: 'ping' } };
    getProvider.mockReturnValue(
      scriptedProvider([
        [usage(10, 5), turn({ toolCalls: [call] })],
        [usage(12, 2), sendCall({ text: 'pong' })],
      ]),
    );

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'hi', recentMessages: [], invocationContext: 'chat' }),
    );

    // The tool result is still surfaced, and the turn reaches its normal final.
    const toolResult = events.find((e) => e.type === 'tool_result');
    expect(toolResult && toolResult.type === 'tool_result' && toolResult.result).toEqual({ echoed: 'ping' });
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe('pong');
  });

  it('does not fail the turn when recordLlmCall throws (spend bookkeeping is fail-safe)', async () => {
    // recordLlmCall runs AFTER the already-billed provider call; a DB blip there must not throw
    // away the whole (successful) turn.
    recordLlmCall.mockRejectedValueOnce(new Error('db down'));
    getProvider.mockReturnValue(scriptedProvider([[usage(7, 3), turn({ text: 'ok' })]]));

    // A job turn (no send tool): the trailing text becomes the final directly, so the assertion
    // is unaffected by the chat silent-turn nudge.
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'zamykasz dzień 2026-06-19', recentMessages: [], invocationContext: 'close_day' }),
    );
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe('ok');
  });

  it('audits a tool call with the pre-turn input.goalId when no goal is created mid-turn', async () => {
    const call: LlmToolCall = { id: 'c1', name: 'echo', args: { message: 'ping' } };
    getProvider.mockReturnValue(
      scriptedProvider([
        [usage(), turn({ toolCalls: [call] })],
        [usage(), sendCall({ text: 'pong' })],
      ]),
    );

    await collect(
      runAgent({ userId: 'u1', goalId: 'g-existing', userMessage: 'hi', recentMessages: [], invocationContext: 'chat' }),
    );

    expect(auditValues).toHaveBeenCalledWith(
      expect.objectContaining({ tool: 'echo', goalId: 'g-existing' }),
    );
  });

  it('audits a same-turn create_goal turn with the refreshed activeGoalId, not the stale null', async () => {
    // Onboarding: no goal at turn start (input.goalId null), create_goal fires, and the audit
    // for the goal-scoped tool in the same turn must attribute to the NEW goal — (4).
    getActiveGoal.mockResolvedValue({ id: 'g-new' });
    const createCall: LlmToolCall = { id: 'c1', name: 'create_goal', args: { title: 'OAP' } };
    const planCall: LlmToolCall = { id: 'c2', name: 'set_plan_day', args: { date: '2026-06-19', type: 'work', planned: {} } };
    getProvider.mockReturnValue(
      scriptedProvider([
        [usage(), turn({ toolCalls: [createCall, planCall] })],
        [usage(), sendCall({ text: 'gotowe' })],
      ]),
    );

    await collect(
      runAgent({ userId: 'u1', userMessage: 'stwórz cel', recentMessages: [], invocationContext: 'chat' }),
    );

    // set_plan_day ran AFTER create_goal refreshed activeGoalId → its audit carries 'g-new'.
    expect(auditValues).toHaveBeenCalledWith(
      expect.objectContaining({ tool: 'set_plan_day', goalId: 'g-new' }),
    );
  });

  it('derives a display toolUseId when the provider gave no id', async () => {
    const call: LlmToolCall = { id: '', name: 'echo', args: { message: 'x' } };
    getProvider.mockReturnValue(
      scriptedProvider([
        [usage(), turn({ toolCalls: [call] })],
        [usage(), turn({ text: 'done' })],
      ]),
    );

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'hi', recentMessages: [] }),
    );
    const toolUse = events.find((e) => e.type === 'tool_use');
    expect(toolUse && toolUse.type === 'tool_use' && toolUse.toolUseId).toBe('echo-0');
  });

  it('blocks the turn with a Polish budget message when over budget, without calling the provider', async () => {
    vi.mocked(assertLlmAllowed).mockResolvedValueOnce('user');

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'cześć', recentMessages: [] }),
    );

    expect(getProvider).not.toHaveBeenCalled();
    const finals = events.filter((e) => e.type === 'final');
    expect(finals).toEqual([{ type: 'final', text: TRAINER_BUDGET_MESSAGE, goalId: null }]);
  });

  // B2: the TURN_MAX_MS watchdog aborts the turn via an AbortSignal. runAgent must observe
  // it — at minimum at the top of each loop iteration — so it stops promptly instead of
  // racing on to another LLM call.
  it('stops without calling the provider when the signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'cześć', recentMessages: [], signal: ac.signal }),
    );

    expect(getProvider).not.toHaveBeenCalled();
    // No final reply is produced — an aborted turn is terminated by the runner, not finalized.
    expect(events.filter((e) => e.type === 'final')).toEqual([]);
  });

  it('stops iterating once its signal is aborted mid-run (does not start a second LLM turn)', async () => {
    const ac = new AbortController();
    let streamCalls = 0;
    // A provider whose FIRST streamTurn yields a non-terminal tool call (forcing another loop
    // pass) and aborts the signal as it finishes — so the loop's top-of-iteration check must
    // bail before a SECOND streamTurn. If the loop ignored the signal it would call streamTurn
    // twice and finalize.
    const abortingProvider: LlmProvider = {
      name: 'mock',
      modelId: 'test-model',
      async *streamTurn(): AsyncIterable<LlmStreamEvent> {
        streamCalls++;
        if (streamCalls === 1) {
          yield usage();
          yield turn({ toolCalls: [{ id: 'fc1', name: 'echo', args: { message: 'hi' } }] });
          ac.abort();
          return;
        }
        // Second call would only happen if the loop ignored the abort.
        yield usage();
        yield turn({ text: 'should never be reached' });
      },
    };
    getProvider.mockReturnValue(abortingProvider);

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'cześć', recentMessages: [], signal: ac.signal }),
    );

    // Exactly one LLM turn ran; the loop aborted before a second.
    expect(streamCalls).toBe(1);
    expect(events.filter((e) => e.type === 'final')).toEqual([]);
  });

  it('does NOT finalize with the busy message when the stream throws because the turn was aborted (watchdog)', async () => {
    // With the signal forwarded into the provider call (B2), an abort that lands before the first
    // event throws (the OpenAI SDK throws APIUserAbortError at request start) — NOT a transient
    // provider failure. The loop must end the turn with no `final` (the runner marks the job
    // failed), never a misleading "trener zajęty" reply. (A mid-stream abort is swallowed by the
    // SDK and handled by the top-of-iteration check + the runChatTurn empty-reply fallback.)
    const ac = new AbortController();
    const abortingProvider: LlmProvider = {
      name: 'mock',
      modelId: 'test-model',
      async *streamTurn(): AsyncIterable<LlmStreamEvent> {
        ac.abort();
        // Throw as the in-flight request would once aborted; the `yield` keeps this a valid
        // generator (unreached because the abort-guarded throw precedes it).
        if (ac.signal.aborted) throw new Error('Request was aborted.');
        yield usage();
      },
    };
    getProvider.mockReturnValue(abortingProvider);

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'cześć', recentMessages: [], signal: ac.signal }),
    );

    expect(events.filter((e) => e.type === 'final')).toEqual([]);
  });

  it('re-checks the spend gate mid-turn (DB sum) and stops once a long turn crosses the cap', async () => {
    // The research tool records its Pro-call cost out-of-band, so an in-memory tally would
    // miss it — only re-reading the DB sum (via assertLlmAllowed) catches the overshoot. The
    // budget mock flips: allowed at the entry gate, then blocked on the mid-turn re-check
    // after iteration 1. The loop must finalize with the budget message before iterating again.
    vi.mocked(assertLlmAllowed)
      .mockResolvedValueOnce(null)    // runAgent entry gate
      .mockResolvedValueOnce('user'); // mid-turn, after iteration 1's recordLlmCall
    const call: LlmToolCall = { id: 'c1', name: 'echo', args: { message: 'spend' } };
    let turns = 0;
    const provider: LlmProvider = {
      name: 'mock',
      modelId: 'm',
      async *streamTurn(): AsyncIterable<LlmStreamEvent> {
        turns++;
        yield usage();
        yield turn({ toolCalls: [call] });
      },
    };
    getProvider.mockReturnValue(provider);

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'zbadaj progresję', recentMessages: [], invocationContext: 'chat' }),
    );

    const final = events.at(-1);
    expect(final).toMatchObject({ type: 'final', text: TRAINER_BUDGET_MESSAGE });
    // Only one iteration ran: the gate fired after iteration 1, before a second provider turn.
    expect(turns).toBe(1);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('captures citations from provider citation events and emits them on the final event', async () => {
    getProvider.mockReturnValue(
      scriptedProvider([
        [
          { type: 'text', delta: 'Z badań wynika, że progresja działa.' },
          { type: 'citation', uri: 'https://example.com/oac-study', title: 'OAC Study' },
          { type: 'citation', uri: 'https://example.com/towel-rows' },
          usage(),
          turn({ text: 'Z badań wynika, że progresja działa.' }),
        ],
      ]),
    );

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'jak progresować OAC?', recentMessages: [] }),
    );
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.citations).toEqual([
      { uri: 'https://example.com/oac-study', title: 'OAC Study' },
      { uri: 'https://example.com/towel-rows', title: undefined },
    ]);
  });

  it('bails with the Polish repeated-error message when the same tool call keeps failing, before MAX_ITERATIONS', async () => {
    // The provider re-sends the SAME failing tool call every turn (mirrors Grok
    // re-emitting a block-less set_plan_day that Zod keeps rejecting). The loop must
    // stop on the repeated-failure guard, not burn all 25 iterations.
    const call: LlmToolCall = { id: 'c1', name: 'failing', args: { date: '2026-06-17' } };
    let turns = 0;
    const provider: LlmProvider = {
      name: 'mock',
      modelId: 'grok-test',
      async *streamTurn(): AsyncIterable<LlmStreamEvent> {
        turns++;
        yield usage();
        yield turn({ toolCalls: [call] });
      },
    };
    getProvider.mockReturnValue(provider);

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'zaplanuj tydzień', recentMessages: [] }),
    );

    const finals = events.filter((e) => e.type === 'final');
    expect(finals).toEqual([{ type: 'final', text: TRAINER_REPEATED_ERROR_MESSAGE, goalId: null }]);
    // Guard trips at 3 identical failures, well before the 25-iteration cap.
    expect(turns).toBe(3);
    expect(turns).toBeLessThanOrEqual(4);
    // No 'max iterations reached' error event was emitted.
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('does not trip the repeated-failure guard on the same tool with different args', async () => {
    // Distinct args = distinct signatures, so legitimate per-day repeats never trip the
    // guard. Three failing calls with different dates, then a clean finalize.
    const mk = (date: string): LlmToolCall => ({ id: `c-${date}`, name: 'failing', args: { date } });
    getProvider.mockReturnValue(
      scriptedProvider([
        [usage(), turn({ toolCalls: [mk('2026-06-17')] })],
        [usage(), turn({ toolCalls: [mk('2026-06-18')] })],
        [usage(), turn({ toolCalls: [mk('2026-06-19')] })],
        [usage(), sendCall({ text: 'gotowe' })],
      ]),
    );

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'hi', recentMessages: [], invocationContext: 'chat' }),
    );
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe('gotowe');
  });

  it('refreshes activeGoalId after a same-turn create_goal so goal-scoped tools see the new goal', async () => {
    // Mirrors DeepSeek's onboarding: create_goal AND a goal-scoped tool in ONE turn.
    // input.activeGoalId is undefined (no goal at turn start). The loop re-queries
    // getActiveGoal only after create_goal succeeds; by then the goal exists, so the
    // refresh returns it and set_plan_day's ctx.activeGoalId must be 'g-new', not undefined.
    getActiveGoal.mockResolvedValue({ id: 'g-new' });
    const createCall: LlmToolCall = { id: 'c1', name: 'create_goal', args: { title: 'OAP' } };
    const planCall: LlmToolCall = { id: 'c2', name: 'set_plan_day', args: { date: '2026-06-19', type: 'work', planned: {} } };
    getProvider.mockReturnValue(
      scriptedProvider([
        [usage(), turn({ toolCalls: [createCall, planCall] })],
        [usage(), sendCall({ text: 'gotowe' })],
      ]),
    );

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'stwórz cel i zaplanuj tydzień', recentMessages: [], invocationContext: 'chat' }),
    );

    expect(planItemCtx.value?.activeGoalId).toBe('g-new');
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe('gotowe');
    // The final event must carry the goal that became active mid-turn so the chat route
    // stamps the persisted assistant reply with it (not the stale start-of-turn null).
    expect(final && final.type === 'final' && final.goalId).toBe('g-new');
  });

  it('folds tool-result videos into final.videos and dedups by slug', async () => {
    // The `videoed` fixture returns three videos, two entries sharing slug 'pull-up';
    // collectVideos keeps the first per slug and surfaces them on the final event.
    // Videos are stapled onto whatever produces `final` — here a terminal send.
    const call: LlmToolCall = { id: 'c1', name: 'videoed', args: {} };
    getProvider.mockReturnValue(
      scriptedProvider([
        [usage(), turn({ toolCalls: [call] })],
        [usage(), sendCall({ text: 'Oto filmy.' })],
      ]),
    );

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'pokaż film', recentMessages: [], invocationContext: 'chat' }),
    );
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe('Oto filmy.');
    expect(final && final.type === 'final' && final.videos).toEqual([
      { slug: 'pull-up', namePl: 'podciąganie', videoId: 'abc12345678', startSec: 42, title: 'T', author: 'A' },
      { slug: 'dips', namePl: 'dipy', videoId: 'xyz98765432', startSec: 0, title: 'T2', author: 'B' },
    ]);
  });

  it('omits final.videos when no tool returned any', async () => {
    getProvider.mockReturnValue(scriptedProvider([[usage(), turn({ text: 'ok' })]]));
    const events = await collect(runAgent({ userId: 'u1', userMessage: 'hi', recentMessages: [] }));
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.videos).toBeUndefined();
  });

  // ---- validation-error recovery (fixes #1, #2, #3, #5) ----

  it('surfaces a ZodError from a write tool as a legible, field-level error to the model', async () => {
    // set_plan_day({}) throws a real ZodError (empty {} against date/type/planned) — the
    // DeepSeek bug. The loop must hand the model a readable error string naming the missing
    // fields, not a generic "validation failed" and not the raw zod JSON blob.
    const call: LlmToolCall = { id: 'c1', name: 'set_plan_day', args: {} };
    getProvider.mockReturnValue(
      scriptedProvider([
        [usage(), turn({ toolCalls: [call] })],
        [usage(), sendCall({ text: 'naprawione' })],
      ]),
    );
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [], invocationContext: 'chat' }),
    );
    const res = events.find((e) => e.type === 'tool_result' && e.name === 'set_plan_day');
    const err = res && res.type === 'tool_result' ? (res.result as { error?: string }).error : undefined;
    expect(err).toBeTruthy();
    // field paths + concrete reasons, not the raw JSON blob and not a generic message
    expect(err).toContain('date');
    expect(err).toContain('type');
    expect(err).toContain('planned');
    expect(err).not.toContain('"code"'); // not the raw zod JSON array
  });

  it('does not abort on the first identical empty-args write failure — re-prompts the model to correct', async () => {
    // DeepSeek emits set_plan_day({}) ×3 byte-identical in ONE turn. The loop must NOT
    // trip MAX_IDENTICAL_FAILURES before the model has seen the error and had a turn to fix
    // it: the first failure is forgiven and a corrective re-prompt is injected, so a clean
    // send on the next turn finalizes successfully.
    const bad: LlmToolCall = { id: 'c1', name: 'set_plan_day', args: {} };
    getProvider.mockReturnValue(
      scriptedProvider([
        [usage(), turn({ toolCalls: [bad] })],         // first failure → forgiven + re-prompt
        [usage(), sendCall({ text: 'poprawione' })],   // model corrects and finalizes
      ]),
    );
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [], invocationContext: 'chat' }),
    );
    const finals = events.filter((e) => e.type === 'final');
    // graceful recovery, NOT the repeated-error abort
    expect(finals).toHaveLength(1);
    expect(finals[0] && finals[0].type === 'final' && finals[0].text).toBe('poprawione');
  });

  it('gives empty-args writes batch strikes + re-nudge — recovers on a clean send below the strike cap', async () => {
    // DeepSeek emits set_plan_day({}) for TWO consecutive turns (past MAX_IDENTICAL_FAILURES=3
    // in per-signature terms), then finally sends a clean reply. Each empty batch is one strike
    // with a re-issued example corrective; the model recovers on strike 2 of 3 instead of being
    // cut off by the identical cap.
    const bad: LlmToolCall = { id: 'c1', name: 'set_plan_day', args: {} };
    getProvider.mockReturnValue(
      scriptedProvider([
        [usage(), turn({ toolCalls: [bad] })],
        [usage(), turn({ toolCalls: [bad] })],
        [usage(), sendCall({ text: 'w końcu poprawione' })],
      ]),
    );
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [], invocationContext: 'chat' }),
    );
    const finals = events.filter((e) => e.type === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0] && finals[0].type === 'final' && finals[0].text).toBe('w końcu poprawione');
  });

  it('does NOT abort a PROGRESSING model: empties interleaved with landed writes keep finishing the plan', async () => {
    // DeepSeek emits set_plan_day({}) INTERLEAVED with valid calls of the SAME tool. A model
    // still landing real days is progressing and must finish — even if its cumulative empty
    // count exceeds the cap. Each batch's empty is a parallel-call artifact (a well-formed
    // sibling exists) so it's skipped without counting; and even without the artifact rule, a
    // landed set_plan_day forgives set_plan_day's own empty count. Here: 6 turns of
    // [empty, good], then a clean send → recovers with all 6 days saved, no recovery abort.
    const bad: LlmToolCall = { id: 'cb', name: 'set_plan_day', args: {} };
    const dates = ['2026-07-01', '2026-07-02', '2026-07-03', '2026-07-04', '2026-07-05', '2026-07-06'];
    const script = dates.map((d, i) => [
      usage(),
      turn({ toolCalls: [bad, { id: `cg${i}`, name: 'set_plan_day', args: { date: d, type: 'work', planned: {} } }] }),
    ]);
    script.push([usage(), sendCall({ text: 'plan gotowy' })]);
    getProvider.mockReturnValue(scriptedProvider(script));
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [], invocationContext: 'chat' }),
    );
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe('plan gotowy'); // recovered, NOT the recovery terminal
    const landed = events.filter(
      (e) => e.type === 'tool_result' && e.name === 'set_plan_day' && (e.result as { ok?: boolean }).ok === true,
    );
    expect(landed.length).toBe(6); // every interleaved good write survived
  });

  it('ABORTS an empty-args storm even when UNRELATED writes keep succeeding (the O2 regression)', async () => {
    // The observed prod failure: 11 empty set_plan_day({}) interleaved with successful
    // append_note/chart_define/create_goal calls. The old CONSECUTIVE counter reset on every
    // unrelated success, so the storm ran to TURN_MAX_MS. The per-tool cap must be immune:
    // append_note's successes are not set_plan_day progress, so the 5th empty aborts the turn
    // with the graceful recovery terminal — bounded, instead of burning the watchdog budget.
    const bad: LlmToolCall = { id: 'cb', name: 'set_plan_day', args: {} };
    const script = Array.from({ length: 10 }, (_, i) => [
      usage(),
      turn({ toolCalls: [bad, { id: `cn${i}`, name: 'append_note', args: { text: `note ${i}` } }] }),
    ]);
    getProvider.mockReturnValue(scriptedProvider(script));
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [], invocationContext: 'chat' }),
    );
    const final = events.find((e) => e.type === 'final');
    // No set_plan_day landed → the plain recovery message (not the partial-plan variant).
    expect(final && final.type === 'final' && final.text).toBe(TRAINER_PLAN_RECOVERY_MESSAGE);
    // Exactly 3 strike batches were attempted (MAX_EMPTY_ARGS_BATCHES), not 10+ iterations.
    const emptyUses = events.filter((e) => e.type === 'tool_use' && e.name === 'set_plan_day');
    expect(emptyUses).toHaveLength(3);
  });

  it('an ALL-EMPTY batch is ONE strike: corrective + CONTINUE, and the model recovers in-turn (§10)', async () => {
    // The pc6 eval's primary failure: DeepSeek dumps 5× set_plan_day({}) in ONE batch on the
    // first plan build. A per-call cap burned out inside that batch and aborted before the
    // model ever saw the corrective — yet the eval showed full recovery on the very next
    // iteration when nudged. So: all calls in the batch error normally, the batch costs ONE
    // strike and emits ONE corrective, and the turn CONTINUES so the model retries with real
    // args — no abort, no degraded stub, plan lands in-turn.
    const empties: LlmToolCall[] = Array.from({ length: 5 }, (_, i) => ({
      id: `ce${i}`,
      name: 'set_plan_day',
      args: {},
    }));
    let seen: import('@/server/llm/provider').LlmMessage[] = [];
    let call = 0;
    const provider: LlmProvider = {
      name: 'mock',
      modelId: 'm',
      async *streamTurn(req: { messages: import('@/server/llm/provider').LlmMessage[] }): AsyncIterable<LlmStreamEvent> {
        const n = call++;
        yield usage();
        if (n === 0) {
          yield turn({ toolCalls: empties });
        } else if (n === 1) {
          seen = [...req.messages];
          yield turn({ toolCalls: [{ id: 'cg', name: 'set_plan_day', args: { date: '2026-07-06', type: 'work', planned: {} } }] });
        } else {
          yield sendCall({ text: 'plan gotowy' }, `fc_done_${n}`);
        }
      },
    };
    getProvider.mockReturnValue(provider);
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [], invocationContext: 'chat' }),
    );
    // Recovered in-turn: the plan write landed and the clean send finalized — no recovery terminal.
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe('plan gotowy');
    const landed = events.find(
      (e) => e.type === 'tool_result' && e.name === 'set_plan_day' && (e.result as { ok?: boolean }).ok === true,
    );
    expect(landed).toBeTruthy();
    // The 5-empty batch produced exactly ONE corrective (one strike), not five.
    const correctives = seen.flatMap((m) =>
      m.role === 'user' ? m.parts.filter((p) => p.text.includes('BEZ argumentów')) : [],
    );
    expect(correctives).toHaveLength(1);
    expect(correctives[0]!.text.match(/BEZ argumentów/g)).toHaveLength(1);
  });

  it('strikes out after 3 consecutive all-empty batches without a landed write', async () => {
    // A model that keeps answering the corrective with another all-empty batch is not going to
    // self-correct — after MAX_EMPTY_ARGS_BATCHES (3) strike batches the turn aborts with the
    // recovery terminal instead of running to MAX_ITERATIONS.
    const empties: LlmToolCall[] = Array.from({ length: 5 }, (_, i) => ({
      id: `ce${i}`,
      name: 'set_plan_day',
      args: {},
    }));
    getProvider.mockReturnValue(
      scriptedProvider(Array.from({ length: 10 }, () => [usage(), turn({ toolCalls: empties })])),
    );
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [], invocationContext: 'chat' }),
    );
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe(TRAINER_PLAN_RECOVERY_MESSAGE);
    expect(recordLlmCall).toHaveBeenCalledTimes(3); // exactly the strike budget, not MAX_ITERATIONS
  });

  it('uses the goal-saved terminal when create_goal landed but no plan write did (the O1 shape)', async () => {
    // Onboarding turn: create_goal succeeds, then the plan build storms empties and strikes
    // out. The goal is real saved state — the terminal must say so ("cel jest już zapisany")
    // instead of a bare technical apology over silent success.
    const empties: LlmToolCall[] = Array.from({ length: 4 }, (_, i) => ({
      id: `ce${i}`,
      name: 'set_plan_day',
      args: {},
    }));
    getProvider.mockReturnValue(
      scriptedProvider([
        [usage(), turn({ toolCalls: [{ id: 'goal', name: 'create_goal', args: { name: 'OAP' } }] })],
        [usage(), turn({ toolCalls: empties })],
        [usage(), turn({ toolCalls: empties })],
        [usage(), turn({ toolCalls: empties })],
      ]),
    );
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'chcę OAP', recentMessages: [], invocationContext: 'chat' }),
    );
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe(TRAINER_GOAL_SAVED_MESSAGE);
  });

  it('skips an empty call that duplicates a well-formed SAME-tool call in one batch (parallel-call artifact)', async () => {
    // DeepSeek pads a parallel batch with an argless duplicate of a call it also sent
    // well-formed. The empty sibling must be short-circuited: not executed (no Zod error),
    // invisible to the chat (no chip claiming a second write), answered toward the MODEL with
    // a benign non-error result (every tool_call id needs a response), and given NO
    // corrective — its landed sibling already proves the model knows the shape.
    const empty: LlmToolCall = { id: 'ce', name: 'set_plan_day', args: {} };
    const good: LlmToolCall = { id: 'cg', name: 'set_plan_day', args: { date: '2026-07-06', type: 'work', planned: {} } };
    let seen: import('@/server/llm/provider').LlmMessage[] = [];
    let call = 0;
    const provider: LlmProvider = {
      name: 'mock',
      modelId: 'm',
      async *streamTurn(req: { messages: import('@/server/llm/provider').LlmMessage[] }): AsyncIterable<LlmStreamEvent> {
        const n = call++;
        if (n === 0) {
          yield usage();
          yield turn({ toolCalls: [empty, good] });
        } else {
          if (n === 1) seen = [...req.messages];
          yield usage();
          yield sendCall({ text: 'gotowe' }, `fc_done_${n}`);
        }
      },
    };
    getProvider.mockReturnValue(provider);
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [], invocationContext: 'chat' }),
    );
    // Only the well-formed sibling reaches the chat event stream — no chip for the artifact.
    const results = events.filter((e) => e.type === 'tool_result' && e.name === 'set_plan_day');
    expect(results).toHaveLength(1);
    expect(results[0] && results[0].type === 'tool_result' && results[0].toolUseId).toBe('cg');
    expect(results[0] && results[0].type === 'tool_result' && (results[0].result as { ok?: boolean }).ok).toBe(true);
    expect(events.filter((e) => e.type === 'tool_use' && e.name === 'set_plan_day')).toHaveLength(1);
    // The model still gets a tool response for the skipped call id (API pairing contract).
    const toolMsgs = seen.filter((m) => m.role === 'tool' && m.name === 'set_plan_day');
    expect(toolMsgs).toHaveLength(2);
    const skippedMsg = toolMsgs.find((m) => m.role === 'tool' && (m.result as { skipped?: string }).skipped);
    expect(skippedMsg && skippedMsg.role === 'tool' && skippedMsg.toolCallId).toBe('ce');
    expect(skippedMsg && skippedMsg.role === 'tool' && (skippedMsg.result as { error?: string }).error).toBeUndefined();
    // No corrective was queued for the artifact.
    const correctives = seen.filter((m) => m.role === 'user' && m.parts.some((p) => p.text.includes('BEZ argumentów')));
    expect(correctives).toHaveLength(0);
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe('gotowe');
  });

  it('never skips a MALFORMED-args call as a duplicate — it executes, errors, and the model re-sends it', async () => {
    // openrouter flags a call whose arguments string failed to parse (argsMalformed): a REAL
    // call whose payload was lost in transit, surfaced as args {}. Deduping it against its
    // well-formed sibling would silently drop a plan day the model believes it wrote — it must
    // take the normal validation-error path so the model is told to re-send it.
    const lost: LlmToolCall = { id: 'cl', name: 'set_plan_day', args: {}, argsMalformed: true };
    const good: LlmToolCall = { id: 'cg', name: 'set_plan_day', args: { date: '2026-07-06', type: 'work', planned: {} } };
    getProvider.mockReturnValue(
      scriptedProvider([
        [usage(), turn({ toolCalls: [lost, good] })],
        [usage(), sendCall({ text: 'poprawione' })],
      ]),
    );
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [], invocationContext: 'chat' }),
    );
    const lostRes = events.find((e) => e.type === 'tool_result' && e.toolUseId === 'cl');
    expect(lostRes && lostRes.type === 'tool_result' && (lostRes.result as { error?: string }).error).toBeTruthy();
    expect(lostRes && lostRes.type === 'tool_result' && (lostRes.result as { skipped?: string }).skipped).toBeUndefined();
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe('poprawione');
  });

  it('counts skipped artifacts toward the cap when their sibling FAILS — [empty, invalid] batches stay bounded', async () => {
    // The artifact test is presence-of-args, not validity. A sibling that keeps failing
    // validation with ROTATING args (each a fresh signature, dodging the identical cap) proves
    // nothing — the skipped empties must be reconciled into the per-tool cap after each batch,
    // or this storm shape bypasses the empty-args bound entirely.
    const script = Array.from({ length: 10 }, (_, i) => [
      usage(),
      turn({
        toolCalls: [
          { id: `ce${i}`, name: 'set_plan_day', args: {} },
          { id: `cx${i}`, name: 'set_plan_day', args: { date: `2026-07-${10 + i}` } }, // fails Zod: no type/planned
        ],
      }),
    ]);
    getProvider.mockReturnValue(scriptedProvider(script));
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [], invocationContext: 'chat' }),
    );
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe(TRAINER_PLAN_RECOVERY_MESSAGE);
    expect(recordLlmCall).toHaveBeenCalledTimes(3); // aborted at the strike cap, not MAX_ITERATIONS
  });

  it('uses the partial-plan terminal when plan writes landed before the empty-args abort', async () => {
    // One real day lands, then the model degenerates into solo empty calls. The abort must
    // acknowledge the saved work (partial-plan variant) instead of the bare apology — the
    // plan the user opens actually has content.
    const good: LlmToolCall = { id: 'cg', name: 'set_plan_day', args: { date: '2026-07-06', type: 'work', planned: {} } };
    const bad: LlmToolCall = { id: 'cb', name: 'set_plan_day', args: {} };
    getProvider.mockReturnValue(
      scriptedProvider([
        [usage(), turn({ toolCalls: [good] })],
        [usage(), turn({ toolCalls: [bad] })],
        [usage(), turn({ toolCalls: [bad] })],
        [usage(), turn({ toolCalls: [bad] })], // 3rd empty batch → strike cap
      ]),
    );
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [], invocationContext: 'chat' }),
    );
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe(TRAINER_PARTIAL_PLAN_MESSAGE);
  });

  it('flushes the corrective re-prompt AFTER all tool results — never interleaved between them', async () => {
    // Assistant turn batches a FAILING write tool then a SUCCEEDING one. The forgiven failure's
    // corrective re-prompt (a user message) must NOT land between the two tool results, which
    // both provider adapters require contiguous. We capture the messages[] the loop hands the
    // provider on the SECOND turn and assert no `user` message sits between two `tool` messages.
    const bad: LlmToolCall = { id: 'c1', name: 'set_plan_day', args: {} };
    const good: LlmToolCall = { id: 'c2', name: 'echo', args: { message: 'ok' } };
    let seen: import('@/server/llm/provider').LlmMessage[] = [];
    let call = 0;
    const provider: LlmProvider = {
      name: 'mock',
      modelId: 'm',
      async *streamTurn(req: { messages: import('@/server/llm/provider').LlmMessage[] }): AsyncIterable<LlmStreamEvent> {
        const n = call++;
        if (n === 0) {
          yield usage();
          yield turn({ toolCalls: [bad, good] });
        } else {
          if (n === 1) seen = [...req.messages]; // snapshot exactly the SECOND turn's input
          yield usage();
          yield sendCall({ text: 'gotowe' }, `fc_done_${n}`);
        }
      },
    };
    getProvider.mockReturnValue(provider);
    await collect(runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [], invocationContext: 'chat' }));

    const roles = seen.map((m) => m.role);
    // Find each user message that comes after the first tool message; none may sit before a
    // later tool message (i.e. no tool message may follow a user message once tools started).
    const firstTool = roles.indexOf('tool');
    expect(firstTool).toBeGreaterThanOrEqual(0);
    const userAfterFirstTool = roles.findIndex((r, i) => i > firstTool && r === 'user');
    if (userAfterFirstTool !== -1) {
      const toolAfterThatUser = roles.findIndex((r, i) => i > userAfterFirstTool && r === 'tool');
      expect(toolAfterThatUser).toBe(-1); // no tool result after the corrective user message
    }
    // Sanity: the corrective directive is present exactly once. An empty-args ({}) write failure
    // gets the blunt "BEZ argumentów" variant (vs the generic "zostało odrzucone" for a malformed
    // but non-empty call).
    const correctives = seen.filter((m) => m.role === 'user' && m.parts.some((p) => p.text.includes('set_plan_day BEZ argumentów')));
    expect(correctives).toHaveLength(1);
  });

  it('does NOT finalize on send_user_message when a write failed in the SAME round; runs the corrective round instead', async () => {
    // The MAJOR bug: the model batches a failing write (set_plan_day({}) → rejected) together
    // with send_user_message("Zapisane!") in ONE round. The write's corrective is queued, but
    // the old terminal-send block finalized with the premature "saved!" text — telling the user
    // it worked while nothing saved and stranding the corrective. The loop must instead hand the
    // send a not-delivered tool response and run the corrective round; the model then fixes the
    // write and re-sends, and THAT text finalizes.
    const bad: LlmToolCall = { id: 'c1', name: 'set_plan_day', args: {} };
    let seen: import('@/server/llm/provider').LlmMessage[] = [];
    let call = 0;
    const provider: LlmProvider = {
      name: 'mock',
      modelId: 'm',
      async *streamTurn(req: { messages: import('@/server/llm/provider').LlmMessage[] }): AsyncIterable<LlmStreamEvent> {
        const n = call++;
        if (n === 0) {
          yield usage();
          yield turn({ toolCalls: [bad, { id: 'fc_send', name: 'send_user_message', args: { has_form: false, text: 'Zapisane! 💪' } }] });
        } else {
          if (n === 1) seen = [...req.messages]; // snapshot exactly the SECOND turn's input
          yield usage();
          yield sendCall({ text: 'Poprawiłem — zapisane.' }, 'fc_send2');
        }
      },
    };
    getProvider.mockReturnValue(provider);
    const events = await collect(runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [], invocationContext: 'chat' }));

    const finals = events.filter((e) => e.type === 'final');
    // (a) the premature "saved!" text is NEVER delivered as a final
    expect(finals.every((e) => e.type === 'final' && e.text !== 'Zapisane! 💪')).toBe(true);
    // the SECOND model call received a not-delivered tool response for send_user_message ...
    const sendToolResp = seen.find((m) => m.role === 'tool' && m.name === 'send_user_message');
    expect(sendToolResp).toBeTruthy();
    expect(sendToolResp && (sendToolResp as { result?: { error?: string } }).result?.error).toBeTruthy();
    // ... AND the write's corrective directive (as a user message)
    const corrective = seen.find((m) => m.role === 'user' && m.parts.some((p) => p.text.includes('set_plan_day')));
    expect(corrective).toBeTruthy();
    // the not-delivered tool response is contiguous with the round's other tool results — no
    // tool message may follow the corrective user message
    const roles = seen.map((m) => m.role);
    const userIdx = roles.findIndex((r, i) => i > roles.indexOf('tool') && r === 'user');
    if (userIdx !== -1) expect(roles.findIndex((r, i) => i > userIdx && r === 'tool')).toBe(-1);
    // (b) after fixing the write and re-sending, the NEW text finalizes — exactly once
    expect(finals).toHaveLength(1);
    expect(finals[0] && finals[0].type === 'final' && finals[0].text).toBe('Poprawiłem — zapisane.');
  });

  it('suppression path: an audit insert failure never fails the turn (bookkeeping is fail-safe)', async () => {
    // Same batched-write-plus-send scenario, but EVERY agent_audit insert throws (both the write's
    // central insert and the suppression path's not-delivered insert). A bookkeeping blip must not
    // abort the turn: the corrective round still runs, the write is fixed, and the re-send finalizes.
    auditValues.mockRejectedValue(new Error('db down'));
    const bad: LlmToolCall = { id: 'c1', name: 'set_plan_day', args: {} };
    let call = 0;
    const provider: LlmProvider = {
      name: 'mock',
      modelId: 'm',
      async *streamTurn(): AsyncIterable<LlmStreamEvent> {
        const n = call++;
        yield usage();
        if (n === 0) {
          yield turn({ toolCalls: [bad, { id: 'fc_send', name: 'send_user_message', args: { has_form: false, text: 'Zapisane!' } }] });
        } else {
          yield sendCall({ text: 'Poprawiłem — zapisane.' }, 'fc_send2');
        }
      },
    };
    getProvider.mockReturnValue(provider);
    const events = await collect(runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [], invocationContext: 'chat' }));
    // no thrown error surfaces; the corrective round completes and the re-send finalizes
    expect(events.some((e) => e.type === 'error')).toBe(false);
    const finals = events.filter((e) => e.type === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0] && finals[0].type === 'final' && finals[0].text).toBe('Poprawiłem — zapisane.');
  });

  it('suppression path: answers EVERY batched send_user_message so no tool call is left unanswered', async () => {
    // The model batches a failing write with TWO send_user_message calls in one round. Both sends
    // must receive a not-delivered tool response — a strict provider rejects the next assistant
    // turn if any prior tool call is unanswered. The old code answered only the first send.
    const bad: LlmToolCall = { id: 'c1', name: 'set_plan_day', args: {} };
    let seen: import('@/server/llm/provider').LlmMessage[] = [];
    let call = 0;
    const provider: LlmProvider = {
      name: 'mock',
      modelId: 'm',
      async *streamTurn(req: { messages: import('@/server/llm/provider').LlmMessage[] }): AsyncIterable<LlmStreamEvent> {
        const n = call++;
        if (n === 0) {
          yield usage();
          yield turn({ toolCalls: [
            bad,
            { id: 'fc_send_a', name: 'send_user_message', args: { has_form: false, text: 'Zapisane A!' } },
            { id: 'fc_send_b', name: 'send_user_message', args: { has_form: false, text: 'Zapisane B!' } },
          ] });
        } else {
          if (n === 1) seen = [...req.messages]; // snapshot the corrective round's input
          yield usage();
          yield sendCall({ text: 'Poprawiłem — zapisane.' }, 'fc_send2');
        }
      },
    };
    getProvider.mockReturnValue(provider);
    const events = await collect(runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [], invocationContext: 'chat' }));

    // BOTH sends got a not-delivered tool response in the messages fed to the second turn
    const sendResponses = seen.filter((m) => m.role === 'tool' && m.name === 'send_user_message');
    expect(sendResponses.map((m) => (m as { toolCallId?: string }).toolCallId).sort()).toEqual(['fc_send_a', 'fc_send_b']);
    expect(sendResponses.every((m) => (m as { result?: { error?: string } }).result?.error)).toBe(true);

    // No assistant tool call in the snapshot is left unanswered
    const answered = new Set(seen.filter((m) => m.role === 'tool').map((m) => (m as { toolCallId?: string }).toolCallId));
    const requested = seen
      .filter((m) => m.role === 'assistant')
      .flatMap((m) => ((m as { toolCalls?: { id: string }[] }).toolCalls ?? []).map((tc) => tc.id));
    for (const id of requested) expect(answered.has(id)).toBe(true);

    // the loop still proceeds and finalizes on the re-send; no error surfaces
    expect(events.some((e) => e.type === 'error')).toBe(false);
    const finals = events.filter((e) => e.type === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0] && finals[0].type === 'final' && finals[0].text).toBe('Poprawiłem — zapisane.');
  });

  it('a failing write batched with send that NEVER recovers still terminates via the write-failure caps', async () => {
    // Loop-safety: the model emits [failing set_plan_day({}), send] every round and never fixes
    // the write. Suppressing the send must NOT create an infinite loop — the empty-args batch
    // strikes (MAX_EMPTY_ARGS_BATCHES) keep ticking and end the turn with the graceful
    // recovery terminal, well before MAX_ITERATIONS.
    const bad: LlmToolCall = { id: 'c1', name: 'set_plan_day', args: {} };
    let turns = 0;
    const provider: LlmProvider = {
      name: 'mock',
      modelId: 'm',
      async *streamTurn(): AsyncIterable<LlmStreamEvent> {
        turns++;
        yield usage();
        yield turn({ toolCalls: [bad, { id: 'fc_send', name: 'send_user_message', args: { has_form: false, text: 'Gotowe!' } }] });
      },
    };
    getProvider.mockReturnValue(provider);
    const events = await collect(runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [], invocationContext: 'chat' }));
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe(TRAINER_PLAN_RECOVERY_MESSAGE);
    // never delivered the premature success text, never ran to the 25-iteration backstop
    expect(events.every((e) => e.type !== 'final' || e.text !== 'Gotowe!')).toBe(true);
    expect(turns).toBeLessThan(25);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('an identical NON-empty failing write batched with send never delivers the success text; terminates via the identical-failures cap', async () => {
    // Escape flavor: the model ignores the corrective and repeats the IDENTICAL non-empty failing
    // write (below MAX_IDENTICAL_FAILURES) batched with the same send. The below-cap branch must
    // RE-ISSUE the rejection corrective so suppression fires on EVERY failing round — otherwise
    // round 2 queues no corrective and the valid send finalizes the false "saved!" before the cap
    // ever trips. A model that never recovers terminates on MAX_IDENTICAL_FAILURES (3) with the
    // graceful recovery terminal.
    const bad: LlmToolCall = { id: 'c1', name: 'set_plan_day', args: { date: '2026-07-01' } }; // non-empty, invalid (missing type/planned)
    let turns = 0;
    const provider: LlmProvider = {
      name: 'mock',
      modelId: 'm',
      async *streamTurn(): AsyncIterable<LlmStreamEvent> {
        turns++;
        yield usage();
        yield turn({ toolCalls: [bad, { id: 'fc_send', name: 'send_user_message', args: { has_form: false, text: 'Zapisane!' } }] });
      },
    };
    getProvider.mockReturnValue(provider);
    const events = await collect(runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [], invocationContext: 'chat' }));
    const finals = events.filter((e) => e.type === 'final');
    // NO final ever carries the premature success text — including round 2's below-cap repeat
    expect(finals.every((e) => e.type === 'final' && e.text !== 'Zapisane!')).toBe(true);
    // terminates via the identical-failures cap (3 rounds), not the false final and not MAX_ITERATIONS
    expect(finals).toEqual([{ type: 'final', text: TRAINER_PLAN_RECOVERY_MESSAGE, goalId: null }]);
    expect(turns).toBe(3);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('marks a forgiven (retryable) write failure as transient on the tool_result', async () => {
    // The same failing set_plan_day({}) repeated until abort. The FIRST result — the one the
    // loop forgives and re-prompts on — must carry transient:true so the chat UI shows a soft
    // status instead of a hard "Błąd" chip for a failure it will retry.
    const bad: LlmToolCall = { id: 'c1', name: 'set_plan_day', args: {} };
    const provider: LlmProvider = {
      name: 'mock',
      modelId: 'm',
      async *streamTurn(): AsyncIterable<LlmStreamEvent> {
        yield usage();
        yield turn({ toolCalls: [bad] });
      },
    };
    getProvider.mockReturnValue(provider);
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [] }),
    );
    const results = events.filter((e) => e.type === 'tool_result' && e.name === 'set_plan_day');
    // first (forgiven, will retry) is transient; the later ones (counting toward abort) are not
    expect(results[0] && results[0].type === 'tool_result' && results[0].transient).toBe(true);
    expect(results.some((e) => e.type === 'tool_result' && e.transient !== true)).toBe(true);
  });

  it('uses the graceful, recoverable terminal message (not the bare przerywam) when a write tool truly exhausts retries', async () => {
    // The model never corrects: identical set_plan_day({}) every turn. After the forgiven
    // first failure + re-prompt, the guard eventually fires. The terminal message must be the
    // graceful, recoverable one that offers a next step.
    const bad: LlmToolCall = { id: 'c1', name: 'set_plan_day', args: {} };
    const provider: LlmProvider = {
      name: 'mock',
      modelId: 'm',
      async *streamTurn(): AsyncIterable<LlmStreamEvent> {
        yield usage();
        yield turn({ toolCalls: [bad] });
      },
    };
    getProvider.mockReturnValue(provider);
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [] }),
    );
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe(TRAINER_PLAN_RECOVERY_MESSAGE);
    // never emits the max-iterations error nor strands silently
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('the plan-recovery terminal never claims data loss (fires whether or not a plan exists)', async () => {
    // The message fires both when a genuine plan-build failed (no plan yet) AND when a spurious
    // write misfired while the plan was fully intact. It must never imply saved days were lost.
    expect(TRAINER_PLAN_RECOVERY_MESSAGE).not.toMatch(/nie zapis|mogł.* się nie|utrac/i);
  });

  it('preserves partial state: a successful write before an aborting failure is not rolled back', async () => {
    // A clean set_plan_day commits (independent upsert), THEN a persistently-failing call
    // aborts. The successful tool_result must survive in the event stream (the loop does not
    // unwind it), and — because a plan write DID land this turn — the terminal is the
    // partial-plan variant that points at the saved work.
    const good: LlmToolCall = { id: 'c0', name: 'set_plan_day', args: { date: '2026-06-22', type: 'work', planned: {} } };
    const bad: LlmToolCall = { id: 'c1', name: 'set_plan_day', args: {} };
    let turns = 0;
    const provider: LlmProvider = {
      name: 'mock',
      modelId: 'm',
      async *streamTurn(): AsyncIterable<LlmStreamEvent> {
        yield usage();
        // first turn lands the good item; every turn re-sends the failing one
        if (turns++ === 0) yield turn({ toolCalls: [good, bad] });
        else yield turn({ toolCalls: [bad] });
      },
    };
    getProvider.mockReturnValue(provider);
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [], invocationContext: 'chat' }),
    );
    const goodRes = events.find((e) => e.type === 'tool_result' && e.name === 'set_plan_day' && (e.result as { ok?: boolean }).ok === true);
    expect(goodRes).toBeTruthy();
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe(TRAINER_PARTIAL_PLAN_MESSAGE);
  });

  it('aborts gracefully when a write tool fails with ROTATING distinct args — does not run to MAX_ITERATIONS', async () => {
    // The model never repeats a byte-identical failing payload, so per-signature forgiveness
    // would forgive every call and MAX_IDENTICAL_FAILURES would never trip. A model emitting
    // set_plan_day with rotating distinct args ({}, {a:1}, {b:2}, ...) must still hit a GLOBAL
    // write-failure cap and end with the graceful recovery text — not loop to 25 iterations.
    let turns = 0;
    const provider: LlmProvider = {
      name: 'mock',
      modelId: 'm',
      async *streamTurn(): AsyncIterable<LlmStreamEvent> {
        const n = turns++;
        yield usage();
        // Each turn a DISTINCT (never-before-seen) failing payload → a fresh signature.
        yield turn({ toolCalls: [{ id: `c${n}`, name: 'set_plan_day', args: { [`k${n}`]: n } }] });
      },
    };
    getProvider.mockReturnValue(provider);
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'zaplanuj', recentMessages: [] }),
    );
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe(TRAINER_PLAN_RECOVERY_MESSAGE);
    // Must stop well before the 25-iteration backstop, and never strand with an error event.
    expect(turns).toBeLessThan(25);
    expect(turns).toBeLessThanOrEqual(7);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('does NOT abort a progressing turn: many distinct write failures, each self-corrected, finalize cleanly', async () => {
    // The legit onboarding case the global cap must NOT punish: across 8 days the model emits
    // a structurally-broken set_plan_day (distinct args → forgiven first-failure) THEN a valid
    // one that lands. Because every failing write is followed by a successful write, the
    // no-progress streak resets each day and never reaches MAX_WRITE_FAILURES — even though the
    // run accumulates 8 total write failures, well over the cap. The turn finalizes normally.
    const scripts: LlmStreamEvent[][] = [];
    for (let d = 0; d < 8; d++) {
      const date = `2026-07-0${d + 1}`;
      // One assistant turn per day: a bad call (distinct broken args) + a good call that lands.
      scripts.push([
        usage(),
        turn({
          toolCalls: [
            { id: `bad-${d}`, name: 'set_plan_day', args: { brokenDay: d } }, // fails validation
            { id: `good-${d}`, name: 'set_plan_day', args: { date, type: 'work', planned: {} } }, // lands
          ],
        }),
      ]);
    }
    scripts.push([usage(), sendCall({ text: 'plan gotowy' })]);
    getProvider.mockReturnValue(scriptedProvider(scripts));

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'rozpisz cały tydzień', recentMessages: [], invocationContext: 'chat' }),
    );
    const final = events.find((e) => e.type === 'final');
    // Finishes normally — NOT the recovery/abort terminal, despite 8 total write failures.
    expect(final && final.type === 'final' && final.text).toBe('plan gotowy');
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('counts key-reordered identical args as ONE signature (canonical stringify)', async () => {
    // The same broken call with keys in a different ORDER is the SAME logical call. With a
    // key-order-stable signature it collapses to one signature, so MAX_IDENTICAL_FAILURES (3)
    // trips after exactly 3 such calls — not later because reordering looked "new" each time.
    // Use the `failing` fixture (non-WRITE) so there's no first-failure forgiveness muddying
    // the count: three reordered-but-equal payloads → identical-failure abort at turn 3.
    const variants: Record<string, number>[] = [
      { a: 1, b: 2 },
      { b: 2, a: 1 },
      { a: 1, b: 2 },
    ];
    let turns = 0;
    const provider: LlmProvider = {
      name: 'mock',
      modelId: 'm',
      async *streamTurn(): AsyncIterable<LlmStreamEvent> {
        const n = turns++;
        yield usage();
        yield turn({ toolCalls: [{ id: `c${n}`, name: 'failing', args: variants[n] ?? { a: 1, b: 2 } }] });
      },
    };
    getProvider.mockReturnValue(provider);
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'hi', recentMessages: [] }),
    );
    const finals = events.filter((e) => e.type === 'final');
    expect(finals).toEqual([{ type: 'final', text: TRAINER_REPEATED_ERROR_MESSAGE, goalId: null }]);
    // Tripped at the 3rd identical(-modulo-key-order) failure, not later.
    expect(turns).toBe(3);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('yields a graceful final (not a bare error) when the loop hits MAX_ITERATIONS', async () => {
    // A model that calls a SUCCEEDING non-terminal tool forever (never sends) keeps the loop
    // iterating with no failures to cap — the only backstop is MAX_ITERATIONS. The user must
    // still get a graceful recovery message, not be stranded by an error event the chat route
    // never persists.
    const provider: LlmProvider = {
      name: 'mock',
      modelId: 'm',
      async *streamTurn(): AsyncIterable<LlmStreamEvent> {
        yield usage();
        yield turn({ toolCalls: [{ id: 'c1', name: 'echo', args: { message: 'again' } }] });
      },
    };
    getProvider.mockReturnValue(provider);
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'hi', recentMessages: [], invocationContext: 'chat' }),
    );
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe(TRAINER_PLAN_RECOVERY_MESSAGE);
    // The user is never stranded by a bare error terminal.
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('folds a tool result citations array into the final event citations', async () => {
    // The `cited` fixture tool returns a result carrying a `citations` array (mirrors
    // web_fetch/research). The loop's collectCitations must surface them on the final.
    const call: LlmToolCall = { id: 'c1', name: 'cited', args: {} };
    getProvider.mockReturnValue(
      scriptedProvider([
        [usage(), turn({ toolCalls: [call] })],
        [usage(), sendCall({ text: 'gotowe' })],
      ]),
    );

    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'hi', recentMessages: [], invocationContext: 'chat' }),
    );
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.citations).toEqual([
      { uri: 'https://src/a', title: 'A' },
      { uri: 'https://src/b', title: undefined },
    ]);
  });

  it('yields a graceful Polish final (never a raw error) when the provider call fails', async () => {
    // Non-transient status → no retry/backoff, so this stays fast while proving the loop
    // converts a thrown provider error into a graceful terminal instead of propagating it.
    getProvider.mockReturnValue(
      throwingProvider({ throwsBeforeSuccess: Infinity, error: { status: 400, message: '400 boom' } }),
    );
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'hej', recentMessages: [], invocationContext: 'chat' }),
    );
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe(TRAINER_BUSY_MESSAGE);
    // The raw "[błąd: 429 Provider returned error]" path is exactly an `error` event reaching
    // the client — assert we never emit one.
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('retries a transient provider error and then completes the turn normally', async () => {
    // Throws a transient 429 on the first streamTurn, succeeds on the retry with a real reply.
    // Proves withStreamRetry is wired into the loop (not just a bare try/catch).
    getProvider.mockReturnValue(
      throwingProvider({
        throwsBeforeSuccess: 1,
        error: { status: 429, message: '429 Provider returned error' },
        successScript: [usage(), sendCall({ text: 'Już działam!' })],
      }),
    );
    const events = await collect(
      runAgent({ userId: 'u1', userMessage: 'hej', recentMessages: [], invocationContext: 'chat' }),
    );
    const final = events.find((e) => e.type === 'final');
    expect(final && final.type === 'final' && final.text).toBe('Już działam!');
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  // ---- activity liveness pulses (throttled) ----

  it('exports ACTIVITY_THROTTLE_MS = 2500', () => {
    expect(ACTIVITY_THROTTLE_MS).toBe(2500);
  });

  it('yields throttled activity events mapped from provider deltas', async () => {
    // Drive the throttle deterministically by stubbing the clock the loop reads (Date.now).
    // The provider generator advances `clock.now` right before each yield, so the loop sees a
    // specific timestamp for each delta as it pulls events (async generators are pull-based).
    // Base is well above the throttle window so the first pulse (lastActivityAt=0) fires.
    const clock = { now: 0 };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    try {
      const provider: LlmProvider = {
        name: 'mock',
        modelId: 'm',
        async *streamTurn(): AsyncIterable<LlmStreamEvent> {
          clock.now = 5000; yield { type: 'thinking', delta: '...' };          // +5000 vs 0   -> thinking
          clock.now = 6000; yield { type: 'thinking', delta: '...' };          // +1000 (<2500) -> suppressed
          clock.now = 8000; yield { type: 'tool_delta', name: 'send_user_message' }; // +3000 -> writing
          clock.now = 9000; yield { type: 'tool_delta', name: 'send_user_message' }; // +1000 -> suppressed
          yield usage();
          yield sendCall({ text: 'gotowe' });
        },
      };
      getProvider.mockReturnValue(provider);
      const events = await collect(
        runAgent({ userId: 'u1', userMessage: 'hej', recentMessages: [], invocationContext: 'chat' }),
      );
      const activity = events.filter((e) => e.type === 'activity');
      expect(activity).toEqual([
        { type: 'activity', phase: 'thinking' },
        { type: 'activity', phase: 'writing' },
      ]);
      const final = events.find((e) => e.type === 'final');
      expect(final && final.type === 'final' && final.text).toBe('gotowe');
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });

  it('maps non-send tool_delta and text deltas to the right phases', async () => {
    // A tool_delta for a NON-send tool is background work -> 'thinking'; a visible text delta is
    // the reply being written -> 'writing'. Spaced past the throttle window so both fire.
    const clock = { now: 0 };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    try {
      const provider: LlmProvider = {
        name: 'mock',
        modelId: 'm',
        async *streamTurn(): AsyncIterable<LlmStreamEvent> {
          clock.now = 5000; yield { type: 'tool_delta', name: 'set_plan_day' }; // -> thinking
          clock.now = 8000; yield { type: 'text', delta: 'pisze' };             // +3000 -> writing
          yield usage();
          yield sendCall({ text: 'gotowe' });
        },
      };
      getProvider.mockReturnValue(provider);
      const events = await collect(
        runAgent({ userId: 'u1', userMessage: 'hej', recentMessages: [], invocationContext: 'chat' }),
      );
      const activity = events.filter((e) => e.type === 'activity');
      expect(activity).toEqual([
        { type: 'activity', phase: 'thinking' },
        { type: 'activity', phase: 'writing' },
      ]);
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });

  it('throttles activity across iterations (one pulse per window, not per delta)', async () => {
    // The throttle window spans the whole turn, not a single provider stream: a nameless
    // tool_delta in a first (tool-calling) iteration and a text delta 1000ms later in the second
    // iteration collapse to ONE pulse, because the clock never advances past the window.
    const clock = { now: 5000 };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    try {
      const provider: LlmProvider = {
        name: 'mock',
        modelId: 'm',
        async *streamTurn(): AsyncIterable<LlmStreamEvent> {
          if (clock.now === 5000) {
            yield { type: 'tool_delta' };                 // first -> thinking (5000 - 0 >= 2500)
            yield usage();
            yield turn({ toolCalls: [{ id: 'c1', name: 'echo', args: { message: 'ping' } }] });
            clock.now = 6000;                             // advance <2500 for the next iteration
            return;
          }
          yield { type: 'text', delta: 'x' };             // 6000 - 5000 = 1000 (<2500) -> suppressed
          yield usage();
          yield sendCall({ text: 'gotowe' });
        },
      };
      getProvider.mockReturnValue(provider);
      const events = await collect(
        runAgent({ userId: 'u1', userMessage: 'hej', recentMessages: [], invocationContext: 'chat' }),
      );
      const activity = events.filter((e) => e.type === 'activity');
      expect(activity).toEqual([{ type: 'activity', phase: 'thinking' }]);
    } finally {
      vi.mocked(Date.now).mockRestore();
    }
  });
});

describe('collectClipFrames', () => {
  it('folds analyze_clip highlights into frames, deduped by id, skipping null photo_id', () => {
    const frames: InlineFrameRef[] = [];
    collectClipFrames({ ok: true, highlights: [
      { label: 'dobra pozycja', description: 'tripod', photo_id: 'p1' },
      { label: 'łokcie', description: 'flare', photo_id: 'p2' },
      { label: 'brak klatki', description: 'x', photo_id: null },
    ] }, frames);
    collectClipFrames({ ok: true, highlights: [{ label: 'dup', description: 'y', photo_id: 'p1' }] }, frames);
    expect(frames).toEqual([
      { id: 'p1', caption: 'tripod' },
      { id: 'p2', caption: 'flare' },
    ]);
  });

  it('ignores non-clip tool results', () => {
    const frames: InlineFrameRef[] = [];
    collectClipFrames({ ok: true, answer: 'not a clip' }, frames);
    expect(frames).toEqual([]);
  });
});
