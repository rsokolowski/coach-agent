import { ZodError } from 'zod';
import { getProvider, getTrainerThinkingLevel } from '@/server/llm/registry';
import { recordLlmCall } from '@/server/llm/cost';
import { buildInitialMessages, buildSystemInstruction } from '@/server/agent/context';
import { resolveTurnGating } from '@/server/agent/gating';
import { neutralTools, toolByName } from '@/server/agent/tools';
import { SendUserMessageInput } from '@/server/agent/tools/send-message';
import { assertLlmAllowed } from '@/server/llm/budget';
import { withStreamRetry } from '@/server/llm/retry';
import { getActiveGoal } from '@/server/db/queries';
import { log } from '@/server/log';
import { db } from '@/server/db/client';
import { agentAudit } from '@/server/db/schema';
import type { LlmMessage } from '@/server/llm/provider';
import type { AgentEvent, AgentInput, Citation, InlineFrameRef, InlineVideoRef, StructuredForm } from '@/server/agent/types';

const MAX_ITERATIONS = 25;

// Throttle for the `activity` liveness pulse: emit at most one per this window across the whole
// turn, so a token-by-token stream can't flood the transport. The first pulse fires immediately
// (lastActivityAt starts at 0, so the first real Date.now() clears the window) — the card comes
// alive the moment the first token flows.
export const ACTIVITY_THROTTLE_MS = 2500;

// How many times the SAME (tool, args) call may return an error before the loop bails.
// Bounds a model that re-sends an identical failing payload (e.g. Grok omitting the
// Zod-required planned.blocks) instead of correcting it; MAX_ITERATIONS is the outer
// backstop. Keyed on a CANONICAL (key-order-stable) signature so reordered-but-equal args
// collapse to one count; keyed on args so legitimate repeats (same tool, different dates)
// don't trip.
const MAX_IDENTICAL_FAILURES = 3;

// Max consecutive BATCHES (loop iterations) in which a tool fails with empty/argless calls,
// before the loop gives up on it. Counted per tool, per batch — NOT per call: DeepSeek's
// observed storm shape is an ALL-EMPTY parallel batch (5× set_plan_day({}) at once), and a
// per-call cap burned out inside that single batch, aborting before the model ever saw the
// corrective — even though the pc6 eval showed it recovers on the very next iteration when
// nudged. One batch = one strike + one corrective + the turn CONTINUES; strikes are forgiven
// only when the SAME tool lands a successful write (a success of a DIFFERENT tool is not
// progress on the storming tool — the O2 lesson). Empty-args failures are excluded from
// MAX_WRITE_FAILURES so an all-empty batch can't burn the global cap before its strikes play
// out; design doc §10 (2026-07-02-set-plan-day-empty-args-reliability-design.md).
const MAX_EMPTY_ARGS_BATCHES = 3;

// Global cap on write-tool failures WITHOUT INTERVENING PROGRESS across a single run.
// The per-signature MAX_IDENTICAL_FAILURES can be defeated by a model that emits failing
// write calls with rotating distinct args ({}, {a:1}, {b:2}, …) — each a "new" signature
// that's forgiven once and never counts toward the identical cap, looping to MAX_ITERATIONS.
// This bound stops that runaway early with the graceful recovery terminal. The counter resets
// on any SUCCESSFUL write, so a turn that genuinely makes progress (e.g. onboarding writing
// many plan days, each failing once then self-correcting) never trips it — only a run that
// keeps failing writes without ever landing one does. Counts forgiven first-failures too,
// since rotating-args failures are all "new" (forgiven) signatures.
const MAX_WRITE_FAILURES = 6;

// Shown (as the coach's reply) when the per-user daily LLM budget is reached. Polish, since
// it surfaces as agent-authored content; see the localization split in CLAUDE.md.
export const TRAINER_BUDGET_MESSAGE =
  'Osiągnięto dzienny limit kosztów AI (zabezpieczenie budżetu). Wstrzymuję odpowiedzi, ' +
  'dopóki zużycie z ostatnich 24 godzin nie spadnie poniżej limitu. Spróbuj ponownie później.';

// Shown (as the coach's reply) when the provider call itself fails — the model host returned an
// error (429 rate-limit, 5xx, dropped connection) that survived the in-turn retries, or a
// non-transient provider error. Polish, agent-authored content.
export const TRAINER_BUSY_MESSAGE =
  'Przepraszam — usługa AI jest chwilowo niedostępna (przeciążenie lub błąd po stronie ' +
  'dostawcy modelu). Nic nie przepadło. Spróbuj ponownie za chwilę. 🙏';

// Shown (as the coach's reply) when the same tool call keeps failing — the loop stops to
// avoid burning the whole turn on an unfixable retry. Polish, agent-authored content.
export const TRAINER_REPEATED_ERROR_MESSAGE =
  'Napotkałem powtarzający się błąd podczas wykonywania jednej z operacji i przerywam, ' +
  'żeby nie zapętlić się na tym samym problemie. Spróbuj ponownie lub sformułuj prośbę inaczej.';

// Graceful terminal shown when a WRITE tool (e.g. add_plan_item) truly exhausts retries.
// It fires in TWO situations: a genuine plan-build that failed (no plan yet) AND a spurious
// write that misfired while a plan already exists — so the copy must be accurate in BOTH:
// acknowledge a momentary technical hiccup on the coach's side and invite the user to say what
// they'd like (which re-tries). Stay neutral — do NOT claim the operation succeeded, and do NOT
// claim any saved data was lost (the older "Twoje dane są bezpieczne, nic nie zginęło" read as a
// false all-clear when a build produced no plan at all). Polish, agent-authored content.
export const TRAINER_PLAN_RECOVERY_MESSAGE =
  'Przepraszam — miałem chwilowy problem techniczny po mojej stronie i nie dokończyłem tej ' +
  'operacji. Napisz, co chcesz zrobić, a spróbuję jeszcze raz.';

// Variant of the recovery terminal for a turn that DID land plan writes before giving up:
// pointing at what persisted beats a bare apology (the O2 eval turn wrote most of a plan, then
// burned out on empty retries — the user saw only "nie dokończyłem" over a working plan).
// Accurate in both onboarding (partial first plan) and steady state (some days updated): it
// claims only "część zmian", never a finished plan. Polish, agent-authored content.
export const TRAINER_PARTIAL_PLAN_MESSAGE =
  'Część zmian w planie udało mi się zapisać — zobacz zakładki Dziś i Plan. Nie dokończyłem ' +
  'jednak wszystkiego przez chwilowy problem techniczny po mojej stronie. Napisz, co chcesz ' +
  'zrobić, a spróbuję jeszcze raz.';

// Fired instead of the generic recovery when the turn ESTABLISHED the goal but no plan write
// landed (the O1 eval shape: create_goal + notes + charts succeeded, then the plan build
// stormed empties and burned out). The goal is real saved state — say so and invite the one
// nudge that finishes the plan, instead of a bare technical apology over silent success.
// Polish, agent-authored content.
export const TRAINER_GOAL_SAVED_MESSAGE =
  'Twój cel jest już zapisany. Nie zdążyłem jednak dokończyć planu treningowego przez ' +
  'chwilowy problem techniczny po mojej stronie — napisz „dokończ plan”, a ułożę go teraz.';

// Write tools whose first structurally-broken call we forgive (re-prompt once with the concrete
// validation error so the model resends corrected args) instead of letting an identical retry
// trip the abort. A graceful TRAINER_PLAN_RECOVERY_MESSAGE replaces the bare abort for these.
const WRITE_TOOLS = new Set([
  'set_plan_day', 'delete_plan_item',
  'create_goal', 'revise_goal', 'update_goal_profile', 'update_user_profile',
  'chart_define', 'append_note',
]);

// Lowers a thrown tool error into a single legible line for the model. A ZodError becomes
// `field.path: reason` per issue (digging one level into invalid_union so "Invalid input"
// becomes "expected number or object"), so the model sees WHICH fields are wrong and WHY —
// not the raw multi-line JSON blob that ZodError.message stringifies to.
function formatToolError(e: unknown): string {
  if (e instanceof ZodError) {
    const parts = e.issues.map((issue) => {
      const path = issue.path.length ? issue.path.join('.') : '(root)';
      let msg = issue.message;
      if (issue.code === 'invalid_union') {
        const opts = (issue as { errors?: Array<Array<{ expected?: string }>> }).errors
          ?.map((branch) => branch[0]?.expected)
          .filter((x): x is string => Boolean(x));
        if (opts && opts.length) msg = `expected ${[...new Set(opts)].join(' or ')}`;
      }
      return `${path}: ${msg}`;
    });
    return `validation failed — ${parts.join('; ')}`;
  }
  return e instanceof Error ? e.message : String(e);
}

// A concrete, copy-pasteable directive for a degenerate empty/argless write call. DeepSeek
// sometimes emits set_plan_day({}) and re-emits it, dodging the generic "fix the args" nudge; an
// explicit "here is a valid call" example (the failing tool's required shape) breaks it out far
// better. Re-issued once per striking batch (not just the first) until MAX_EMPTY_ARGS_BATCHES.
function emptyArgsCorrective(toolName: string): string {
  // The set_plan_day example mirrors plannedSchema (plan.ts) — keep it in sync if that changes.
  const example =
    toolName === 'set_plan_day'
      ? ' Przykład poprawnego wywołania: {"target":"pon","type":"work","planned":{"title":"Trening A",' +
        '"estimated_duration_min":40,"blocks":[{"name":"Główny","exercises":[{"exercise_name":"Przysiady",' +
        '"target":{"sets":3,"reps":10}}]}]}}.'
      : '';
  return (
    `Wywołałeś narzędzie ${toolName} BEZ argumentów (puste {}). To narzędzie WYMAGA kompletu pól — ` +
    `wypełnij WSZYSTKIE wymagane pola pełną treścią i wywołaj je ponownie; nigdy nie wysyłaj pustego {}.` +
    example
  );
}

// The single definition of "empty args" for the storm guards in the tool loop: absent, or an
// object with no keys. Both the counting branch and the batch-artifact sibling test use it —
// two hand-rolled copies with opposite polarity would drift apart silently.
function isEmptyArgs(args: unknown): boolean {
  return args == null || (typeof args === 'object' && Object.keys(args).length === 0);
}

// Key-order-stable JSON for the failed-call signature: recursively sort object keys so the
// SAME logical call serialized with reordered keys ({a,b} vs {b,a}) collapses to one signature.
// Without this, key-order-sensitive JSON.stringify lets a reordered identical retry read as a
// fresh signature and dodge MAX_IDENTICAL_FAILURES. Arrays keep their order (order is meaningful).
function canonicalStringify(value: unknown): string {
  // BigInt would make JSON.stringify throw; coerce to a string token instead. undefined/function
  // stringify to undefined → 'null'. (Args come from JSON-parsed tool calls, so these are
  // defensive — the signature only needs to be stable and collision-free enough to dedupe.)
  if (typeof value === 'bigint') return `${value}n`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`).join(',')}}`;
}

// Injected (as a bracketed system directive in a user turn — the neutral LlmMessage union
// has no system role) when a chat turn stops without calling send_user_message. One re-prompt
// recovers the dangling-lead-in failure; a second miss falls back to the trailing text.
const SILENT_TURN_NUDGE =
  '[System: Nie wysłałeś jeszcze wiadomości do użytkownika. Odpowiedz teraz, wywołując ' +
  'narzędzie send_user_message — to jedyny sposób, w jaki Twoja odpowiedź trafia na ekran.]';

// Tool response handed back for a send_user_message that rode in the SAME round as a failed
// tool call (a rejected write, or an argless retry the model was told to redo). The reply is
// NOT delivered — otherwise the user is told "done" while the write never landed. Rides the
// normal tool-response channel (every streamed tool call must get a response for both providers)
// so the loop can keep going: the model fixes the failure and calls send_user_message again.
// Polish, matching this file's other in-loop model directives (SILENT_TURN_NUDGE, correctives).
const SEND_NOT_DELIVERED_MESSAGE =
  'Twoja wiadomość NIE została wysłana do użytkownika, ponieważ w tej samej turze nie powiodło ' +
  'się wywołanie innego narzędzia (patrz błędy narzędzi powyżej). Nie informuj użytkownika, że ' +
  'operacja się udała. Napraw nieudane wywołanie i wywołaj send_user_message ponownie.';

// Citations arrive on two channels: the provider's 'citation' stream events (Gemini
// grounding) AND tool results that carry a `citations` array (only web_search does;
// web_fetch returns {url,title,summary,fetched_at} and research returns {answer,model}).
// This folds the latter into the accumulating list, deduped by uri.
function collectCitations(result: unknown, citations: Citation[]): void {
  if (result && typeof result === 'object' && Array.isArray((result as { citations?: unknown }).citations)) {
    for (const c of (result as { citations: Array<{ uri?: string; title?: string }> }).citations) {
      if (c?.uri && !citations.some((x) => x.uri === c.uri)) citations.push({ uri: c.uri, title: c.title });
    }
  }
}

// Mirror of collectCitations for fetch_exercise_videos: fold each tool result's `videos`
// array into the run-wide list, deduped by SLUG (the chat resolution index is slug-keyed;
// two exercises can share one video, both must stay addressable). The loop attaches these to
// the final event — the model carries only a slug, never a URL.
function collectVideos(result: unknown, videos: InlineVideoRef[]): void {
  if (result && typeof result === 'object' && Array.isArray((result as { videos?: unknown }).videos)) {
    for (const v of (result as { videos: InlineVideoRef[] }).videos) {
      if (v?.slug && !videos.some((x) => x.slug === v.slug)) videos.push(v);
    }
  }
}

// Mirror of collectVideos for analyze_clip: fold each tool result's `highlights` into the
// run-wide frame list, deduped by photo id (frames have no slug). A highlight with a null
// photo_id (frame extraction failed) is skipped — the model can still mention it in prose,
// but there is no #frame target. caption carries the highlight description (shown expanded).
function collectClipFrames(result: unknown, frames: InlineFrameRef[]): void {
  if (result && typeof result === 'object' && Array.isArray((result as { highlights?: unknown }).highlights)) {
    for (const h of (result as { highlights: Array<{ photo_id?: string | null; description?: string }> }).highlights) {
      if (h?.photo_id && !frames.some((x) => x.id === h.photo_id)) {
        frames.push({ id: h.photo_id, caption: h.description ?? '' });
      }
    }
  }
}
export { collectClipFrames };

export async function* runAgent(input: AgentInput): AsyncIterable<AgentEvent> {
  // Pin the turn's clock ONCE so the preamble ([TEN TYDZIEŃ]/[Teraz], via buildInitialMessages)
  // and every tool's ctx.now read the IDENTICAL instant. Evaluating `input.now ?? new Date()`
  // independently in each place lets them disagree across local midnight — a weekday/relative
  // date the model planned off [TEN TYDZIEŃ] could then resolve to a different day. One clock.
  input = { ...input, now: input.now ?? new Date() };

  // Resolved once by the caller (chat route / job runner) BEFORE the turn, but a model can
  // call create_goal AND goal-scoped tools (add_plan_item, workbook_*) in the SAME turn.
  // Mutable so we can refresh it after a successful create_goal — otherwise the later
  // goal-scoped calls in that turn fail with "no active goal" (see loop.test.ts). Carried
  // on every `final` event so callers stamp the assistant message with the end-of-turn goal.
  let activeGoalId = input.activeGoalId;

  // TURN_MAX_MS watchdog (B2): if the signal is already aborted before we even build the
  // turn, bail immediately — don't select a provider or build the (DB-backed) preamble. The
  // runner only aborts after the budget elapses, so this is the defensive front edge; the
  // load-bearing per-iteration check is inside the loop. No `final` — the runner terminates.
  if (input.signal?.aborted) {
    log.warn({ userId: input.userId }, 'agent loop aborted by signal before start; stopping');
    return;
  }

  // Per-request cost guard: refuse the turn before spending a single token if the kill switch
  // is on or a rolling-24h budget (global or this user's) is already reached. Covers all
  // callers (chat, comeback opener, jobs). Re-checked mid-turn after each iteration's cost.
  if (await assertLlmAllowed(input.userId, input.now)) {
    log.warn({ userId: input.userId }, 'LLM spend gate blocked turn at entry');
    yield { type: 'final', text: TRAINER_BUDGET_MESSAGE, goalId: activeGoalId ?? null };
    return;
  }

  // One gating resolution per turn: the system instruction (onboarding playbook) and the
  // advertised tool catalog (goal-lifecycle tools) stay consistent with each other and
  // with buildPreamble's draft-is-not-active rule.
  const gating = await resolveTurnGating(input.userId, activeGoalId);
  const system = await buildSystemInstruction(gating);
  const messages: LlmMessage[] = await buildInitialMessages(input);
  const provider = getProvider();
  const thinking = getTrainerThinkingLevel();
  // Chat turns reply via the terminal send_user_message tool; job turns (close_day, etc.)
  // keep the old "trailing text is the result" model and never get the send tool.
  const isChat = (input.invocationContext ?? 'chat') === 'chat';
  const tools = neutralTools(gating).filter((t) => isChat || t.name !== 'send_user_message');
  let reprompted = false;
  const citations: Citation[] = [];
  const videos: InlineVideoRef[] = [];
  const frames: InlineFrameRef[] = [];
  // (tool, canonical-args) signature -> consecutive error count, across iterations. Lets the
  // loop bail when a model re-sends an identical failing call instead of fixing it.
  const failedSignatures = new Map<string, number>();
  // Consecutive write-tool failures with no successful write in between. Resets on any write
  // success. Backstops the rotating-args escape that per-signature forgiveness can't catch
  // while letting a genuinely-progressing turn stumble freely (see MAX_WRITE_FAILURES).
  // (Known gap, accepted: like the old empty-args counter, this global reset can be extended
  // by unrelated successes — but rotating NON-empty failures interleaved with real progress
  // haven't been observed, and MAX_ITERATIONS still bounds the turn.)
  let writeFailuresNoProgress = 0;
  // Per-tool count of empty-args BATCH strikes this turn (see MAX_EMPTY_ARGS_BATCHES),
  // forgiven only when the SAME tool lands a successful write.
  const emptyArgsStrikesByTool = new Map<string, number>();
  // Whether a plan mutation (set_plan_day / delete_plan_item) landed this turn, and whether
  // the goal itself was created. A give-up terminal picks the most truthful copy: point at
  // the saved plan > point at the saved goal > bare apology.
  let planWriteLanded = false;
  let goalCreatedThisTurn = false;
  const writeRecoveryText = () =>
    planWriteLanded
      ? TRAINER_PARTIAL_PLAN_MESSAGE
      : goalCreatedThisTurn
        ? TRAINER_GOAL_SAVED_MESSAGE
        : TRAINER_PLAN_RECOVERY_MESSAGE;

  // Timestamp of the last emitted `activity` pulse; 0 so the first real token clears the window.
  // Spans the whole turn (not one provider stream), so throttling holds across iterations.
  let lastActivityAt = 0;

  let iter = 0;
  while (iter++ < MAX_ITERATIONS) {
    // TURN_MAX_MS watchdog (B2): the runner aborts the signal when the turn's wall-clock
    // budget is exceeded. Bail at the top of each iteration BEFORE starting another LLM
    // call so a hung turn stops promptly (the runner's timeout race bounds it regardless,
    // but this prevents a fresh token-burning request). No `final` is emitted — an aborted
    // turn is terminated by the runner (markJobFailed), not finalized as a coach reply.
    if (input.signal?.aborted) {
      log.warn({ userId: input.userId, iter }, 'agent loop aborted by signal; stopping');
      return;
    }

    let collectedText = '';
    let assistant: Extract<LlmMessage, { role: 'assistant' }> | null = null;
    let usage: { inTokens: number; outTokens: number; cachedInTokens: number; costUsd?: number } | null = null;

    try {
      // withStreamRetry retries a transient upstream failure (429/5xx/dropped connection) that
      // throws BEFORE the first event — the common rate-limit case — without double-emitting a
      // partially-streamed turn. A failure that survives retries (or any non-transient error)
      // falls through to the catch, which ends the turn with a graceful Polish final instead of
      // letting the exception escape to the SSE wrapper as a raw "[błąd: ...]" bubble. The
      // durable `signal` (B2 TURN_MAX_MS watchdog) is threaded into streamTurn so an aborted
      // turn cancels the in-flight provider call, not just the next iteration's gate.
      for await (const ev of withStreamRetry(
        () => provider.streamTurn({ system, messages, tools, thinking, signal: input.signal }),
        {
          onRetry: (err, attempt, delay) =>
            log.warn({ err, userId: input.userId, iter, attempt, delay }, 'trainer turn: retrying transient provider error'),
        },
      )) {
        // An `activity` liveness pulse (never the token content): text/reply args → 'writing',
        // reasoning or background tool args → 'thinking'. Throttled below so a token-by-token
        // stream can't flood the transport; the branch bodies stay exactly as before.
        let phase: 'thinking' | 'writing' | null = null;
        if (ev.type === 'text') {
          // Reply-at-`final` (Md2): the visible reply lands via send_user_message → `final`.
          // We still accumulate the streamed text as a fallback for the no-tool-call terminal
          // (and job turns), but the deltas are never yielded — the loop emits no delta events.
          collectedText += ev.delta;
          phase = 'writing';
        } else if (ev.type === 'thinking') {
          // The thought CONTENT is still dropped (trainer UI does not surface thoughts); only the
          // fact that reasoning tokens are flowing feeds the liveness pulse.
          phase = 'thinking';
        } else if (ev.type === 'tool_delta') {
          // The terminal reply rides in send_user_message args, so those are 'writing'; any other
          // tool's args are background work → 'thinking'.
          phase = ev.name === 'send_user_message' ? 'writing' : 'thinking';
        } else if (ev.type === 'citation') {
          if (ev.uri && !citations.some((c) => c.uri === ev.uri)) citations.push({ uri: ev.uri, title: ev.title });
        } else if (ev.type === 'usage') {
          usage = { inTokens: ev.inTokens, outTokens: ev.outTokens, cachedInTokens: ev.cachedInTokens, costUsd: ev.costUsd };
        } else if (ev.type === 'turn') {
          assistant = ev.assistant;
        }
        if (phase && Date.now() - lastActivityAt >= ACTIVITY_THROTTLE_MS) {
          lastActivityAt = Date.now();
          yield { type: 'activity', phase };
        }
      }
    } catch (err) {
      // TURN_MAX_MS watchdog (B2): an abort that lands BEFORE the first event throws here (the
      // OpenAI SDK throws APIUserAbortError when the signal is already aborted at request start).
      // That is NOT a transient provider failure — the runner has already (or is about to) mark the
      // job failed — so end the turn with NO `final`, exactly like the top-of-iteration abort exit;
      // emitting TRAINER_BUSY_MESSAGE would mislabel a timeout as "trener zajęty". (A MID-stream
      // abort is instead SWALLOWED by the SDK — the stream ends cleanly with partial text, caught by
      // the next iteration's top-of-loop check + the runChatTurn empty-reply fallback, not here.)
      if (input.signal?.aborted) {
        log.warn({ userId: input.userId, iter }, 'agent loop: provider stream aborted by watchdog; stopping without final');
        return;
      }
      log.error({ err, userId: input.userId, iter }, 'trainer turn: provider stream failed');
      // Known limitation (same as the pre-retry behavior, where the exception escaped): if the
      // provider billed for partial output before a mid-stream drop, that spend isn't recorded.
      // The common 429 throws before any token, so there is nothing to record on that path.
      yield { type: 'final', text: TRAINER_BUSY_MESSAGE, goalId: activeGoalId ?? null };
      return;
    }

    if (usage) {
      // Bookkeeping must never fail the turn. A transient DB blip here would otherwise throw
      // AFTER the (already-billed) provider call — the wrong failure direction — and drop the
      // spend record. Log loudly and continue; the mid-turn gate below re-reads the DB sum, so a
      // dropped record only means this one call isn't counted toward the cap.
      try {
        await recordLlmCall({
          userId: input.userId,
          model: provider.modelId,
          inTokens: usage.inTokens,
          outTokens: usage.outTokens,
          cachedInTokens: usage.cachedInTokens,
          costUsd: usage.costUsd,
          source: input.invocationContext ?? 'chat',
        });
      } catch (err) {
        log.error({ err, userId: input.userId }, 'recordLlmCall failed; continuing turn');
      }
    }

    // Mid-turn re-check: a single long turn (e.g. one calling the Pro `research` tool, which
    // records its own cost out-of-band) can blow past the entry gate. Re-read the DB sum via
    // assertLlmAllowed — NOT an in-memory tally, which would miss that out-of-band spend — and
    // stop before the next provider call once the user/global cap (or kill switch) is hit.
    if (await assertLlmAllowed(input.userId, input.now)) {
      log.warn({ userId: input.userId, iter }, 'LLM spend gate blocked mid-turn');
      yield { type: 'final', text: TRAINER_BUDGET_MESSAGE, goalId: activeGoalId ?? null };
      return;
    }

    const toolCalls = assistant?.toolCalls ?? [];

    if (toolCalls.length === 0) {
      // Job turns end here (no send tool); chat turns that stop without sending get one
      // system nudge, then fall back to the trailing text so the user is never stranded.
      if (isChat && !reprompted) {
        messages.push({ role: 'user', parts: [{ type: 'text', text: SILENT_TURN_NUDGE }] });
        reprompted = true;
        continue;
      }
      yield {
        type: 'final',
        text: assistant?.text ?? collectedText,
        citations: citations.length > 0 ? citations : undefined,
        videos: videos.length > 0 ? videos : undefined,
        frames: frames.length > 0 ? frames : undefined,
        goalId: activeGoalId ?? null,
      };
      return;
    }

    // Push the assistant turn (carries providerState for faithful replay) then run tools.
    messages.push(assistant!);

    // Corrective re-prompts for forgiven write failures are collected here and flushed as a
    // SINGLE user message AFTER the tool loop — never interleaved between an assistant turn's
    // tool results, which both provider adapters require to be contiguous (OpenAI rejects a
    // user message between tool responses; Gemini's functionResponse coalescing breaks).
    const correctivePrompts: string[] = [];
    // Batch-scoped bookkeeping for the empty-args strike pass after this loop: which write
    // tools landed a successful call in THIS batch, which tools errored on empty args, and
    // which had empty duplicates skipped optimistically as artifacts.
    const landedThisBatch = new Set<string>();
    const emptyArgsToolsThisBatch = new Set<string>();
    const skippedArtifacts = new Set<string>();

    for (let i = 0; i < toolCalls.length; i++) {
      const tc = toolCalls[i]!;
      // send_user_message is terminal — handled after this loop, never executed as a tool.
      if (isChat && tc.name === 'send_user_message') continue;
      const toolUseId = tc.id || `${tc.name}-${i}`;

      const argsEmpty = isEmptyArgs(tc.args);
      const isWrite = WRITE_TOOLS.has(tc.name);
      // Parallel-batch artifact (DeepSeek quirk): an argless duplicate of a tool the SAME
      // assistant message also calls well-formed carries no intent — executing it would only
      // produce a validation error and a corrective the model doesn't need. Skip the execute
      // and answer with a benign non-error result (every tool_call id still needs a response);
      // whether it also stays out of the empty-args cap is decided AFTER the batch, once we
      // know if the sibling actually landed (see the reconciliation below). Never applies to a
      // MALFORMED call (argsMalformed): that is a real call whose payload was lost in transit,
      // and silently "deduping" it would drop a day the model believes it wrote. Safe for
      // WRITE_TOOLS only: each has required fields, so an empty call is never legitimate.
      const batchArtifact =
        argsEmpty &&
        isWrite &&
        tc.argsMalformed !== true &&
        toolCalls.some((other, j) => j !== i && other.name === tc.name && !isEmptyArgs(other.args));

      // Artifacts produce no chat events: a chip for a skipped no-op would render as a second
      // green "OK" next to its sibling's real write. The audit row and the model-facing tool
      // response below still happen.
      if (!batchArtifact) yield { type: 'tool_use', toolUseId, name: tc.name, input: tc.args };

      const tool = toolByName.get(tc.name);
      let result: unknown;
      if (!tool) {
        result = { error: `unknown tool: ${tc.name}` };
      } else if (batchArtifact) {
        result = { skipped: `empty duplicate of a well-formed ${tc.name} call in the same batch — ignored` };
        skippedArtifacts.add(tc.name);
      } else {
        try {
          result = await tool.execute(tc.args, {
            userId: input.userId,
            goalId: input.goalId,
            activeGoalId,
            invocationContext: input.invocationContext ?? 'chat',
            jobId: input.jobId,
            // The turn's pinned clock (set once at the top of runAgent) — the SAME instant the
            // preamble's [TEN TYDZIEŃ] was built from, so a weekday/relative spec a date-resolving
            // tool (add_plan_item) resolves matches the dates the model saw in the prompt.
            now: input.now,
          });
        } catch (e) {
          result = { error: formatToolError(e) };
        }
      }

      // Audit is bookkeeping: a DB failure here must never fail the turn AFTER the tool already
      // executed (its mutation has landed). Log loudly and continue. Stamp `activeGoalId` —
      // refreshed after a same-turn create_goal — so the onboarding turn that creates the goal
      // attributes its tool calls to the new goal instead of the stale pre-turn (null) goalId.
      try {
        await db.insert(agentAudit).values({
          userId: input.userId,
          goalId: activeGoalId ?? input.goalId ?? null,
          tool: tc.name,
          input: tc.args as object,
          result: result as object,
        });
      } catch (err) {
        log.error({ err, userId: input.userId }, 'agent_audit insert failed; continuing turn');
      }

      collectCitations(result, citations);
      collectVideos(result, videos);
      collectClipFrames(result, frames);

      // Bound identical failing retries. Only error results count toward the cap; a
      // success leaves the signature untouched (errors are what we bound).
      const isError = result != null && typeof result === 'object' && 'error' in result;

      // Forgive the FIRST failure of a write tool's signature: the model has never been shown
      // this exact call's validation error, so we re-prompt with the concrete detail (after the
      // loop) instead of counting it toward the abort cap. Turns an add_plan_item({}) (which
      // never self-corrects on its own) into a one-prompt recovery. `transient` marks the
      // failure as retryable on the event wire; the chip UI no longer renders statuses, so the
      // flag exists for event consumers (persisted job events) and this soft-vs-hard split.
      const sig = `${tc.name}:${canonicalStringify(tc.args)}`;
      const transient = isError && (failedSignatures.get(sig) ?? 0) === 0 && isWrite;
      // A landed write is progress: clear the global no-progress streak, and forgive the empty-
      // args strikes of THIS tool only — a skipped batch artifact executed nothing and proves
      // nothing, so it neither counts as progress nor as failure (yet — see the strike pass).
      if (isWrite && !isError && !batchArtifact) {
        writeFailuresNoProgress = 0;
        emptyArgsStrikesByTool.delete(tc.name);
        landedThisBatch.add(tc.name);
        if (tc.name === 'set_plan_day' || tc.name === 'delete_plan_item') planWriteLanded = true;
      }

      if (!batchArtifact) yield { type: 'tool_result', toolUseId, name: tc.name, result, transient };
      messages.push({ role: 'tool', toolCallId: tc.id, name: tc.name, result });

      // A successful create_goal in this turn makes a goal active that wasn't when the
      // caller resolved input.activeGoalId. Refresh from the DB so subsequent same-turn
      // goal-scoped tool calls (add_plan_item, workbook_*) see it instead of throwing
      // "no active goal". Rare (only right after create_goal), so the re-query is cheap.
      if (tc.name === 'create_goal' && !isError) {
        activeGoalId = (await getActiveGoal(input.userId))?.id ?? activeGoalId;
        goalCreatedThisTurn = true;
      }

      if (isError) {
        // Global write-failure backstop: count every NON-EMPTY write failure (forgiven or not)
        // but reset on any successful write (above), so this fires only on a run that keeps
        // failing writes without progress — catching rotating-args runaways that never repeat
        // a signature and so dodge the per-signature identical cap below, while sparing a turn
        // that legitimately self-corrects each failing write. Empty-args failures are excluded:
        // they are governed by the per-batch strike system (an all-empty batch of 5 would
        // otherwise burn this global cap before its strikes could play out).
        if (isWrite && !argsEmpty && ++writeFailuresNoProgress > MAX_WRITE_FAILURES) {
          log.warn(
            { userId: input.userId, tool: tc.name, writeFailuresNoProgress },
            'agent loop: too many write-tool failures without progress; stopping to avoid retry loop',
          );
          yield { type: 'final', text: writeRecoveryText(), goalId: activeGoalId ?? null };
          return;
        }
        if (argsEmpty) {
          // Degenerate empty/argless call. Keep the per-signature count ticking so the
          // tool_result `transient` flag (computed above) stays "soft on first, hard on repeat"
          // for the chat UI. Counting, the corrective, and the abort all happen per BATCH in
          // the strike pass below — N empties in one parallel batch are ONE strike, not N.
          failedSignatures.set(sig, (failedSignatures.get(sig) ?? 0) + 1);
          emptyArgsToolsThisBatch.add(tc.name);
        } else if (transient) {
          // Mark the signature as seen-once (so the next identical call counts) and queue a
          // corrective directive handing the model the concrete error (mirrors SILENT_TURN_NUDGE).
          failedSignatures.set(sig, 1);
          const detail = (result as { error: string }).error;
          correctivePrompts.push(
            `Wywołanie narzędzia ${tc.name} zostało odrzucone: ${detail}. Popraw argumenty i wywołaj je ponownie.`,
          );
        } else {
          const count = (failedSignatures.get(sig) ?? 0) + 1;
          failedSignatures.set(sig, count);
          if (count >= MAX_IDENTICAL_FAILURES) {
            log.warn(
              { userId: input.userId, tool: tc.name, failures: count },
              'agent loop: identical tool call failed repeatedly; stopping to avoid retry loop',
            );
            // Write tools get the graceful, recoverable terminal (partial plan already
            // persists via independent upserts); other tools keep the generic message.
            const text = isWrite ? writeRecoveryText() : TRAINER_REPEATED_ERROR_MESSAGE;
            yield { type: 'final', text, goalId: activeGoalId ?? null };
            return;
          }
          // Below-cap identical repeat of a write's rejected call: RE-ISSUE the rejection
          // corrective (the transient branch issued it on the first failure; mirrors how the
          // empty-args branch re-issues every time). Without it, a send batched with the repeat
          // sees correctivePrompts empty, suppression below doesn't fire, and the false "saved!"
          // finalizes before MAX_IDENTICAL_FAILURES can trip. Keeps "corrective queued ⇔ model
          // told to retry ⇔ don't finalize" intact; termination still lands on the cap above.
          if (isWrite) {
            const detail = (result as { error: string }).error;
            correctivePrompts.push(
              `Wywołanie narzędzia ${tc.name} zostało odrzucone: ${detail}. Popraw argumenty i wywołaj je ponownie.`,
            );
          }
        }
      }
    }

    // Empty-args strike pass (per BATCH, not per call — see MAX_EMPTY_ARGS_BATCHES). A tool
    // that errored on empty args this batch, or whose skipped artifacts turned out to have no
    // landed sibling (the skip assumed the well-formed sibling proves the tool fine; a sibling
    // that FAILED validation proves nothing — without reconciling, a repeating
    // [empty, invalid-non-empty-args] batch would bypass the cap), takes ONE strike and gets
    // ONE example-bearing corrective — then the turn CONTINUES, because the observed storms
    // self-correct on the very next iteration once nudged. A tool that landed a write this
    // batch is forgiven outright. Only a tool striking out MAX_EMPTY_ARGS_BATCHES times
    // without ever landing aborts the turn.
    for (const name of skippedArtifacts) {
      if (!landedThisBatch.has(name)) emptyArgsToolsThisBatch.add(name);
    }
    for (const name of emptyArgsToolsThisBatch) {
      if (landedThisBatch.has(name)) continue;
      const strikes = (emptyArgsStrikesByTool.get(name) ?? 0) + 1;
      emptyArgsStrikesByTool.set(name, strikes);
      if (strikes >= MAX_EMPTY_ARGS_BATCHES) {
        log.warn(
          { userId: input.userId, tool: name, emptyArgsBatches: strikes },
          'agent loop: repeated empty-args batches of one tool without a landed write; stopping to avoid retry loop',
        );
        const text = WRITE_TOOLS.has(name) ? writeRecoveryText() : TRAINER_REPEATED_ERROR_MESSAGE;
        yield { type: 'final', text, goalId: activeGoalId ?? null };
        return;
      }
      correctivePrompts.push(emptyArgsCorrective(name));
    }

    const send = isChat ? toolCalls.find((tc) => tc.name === 'send_user_message') : undefined;

    // Don't finalize a "saved!" reply on top of a failed write. If this round queued a corrective
    // (a rejected write, or an argless call the model was told to redo), a batched send_user_message
    // would tell the user the operation succeeded while nothing landed — and the queued corrective
    // would never reach the model. Instead give the send a not-delivered tool response and run the
    // corrective round; the model fixes the failure and re-sends. The write's failure counters keep
    // ticking with no progress, so a model that never recovers still terminates on the existing caps
    // (MAX_EMPTY_ARGS_BATCHES / MAX_WRITE_FAILURES / MAX_IDENTICAL_FAILURES / MAX_ITERATIONS) — no
    // new cap machinery. Append the response BEFORE the corrective flush so all of this round's tool
    // responses stay contiguous (both provider adapters require it), then the corrective user turn.
    const suppressSend = send != null && correctivePrompts.length > 0;
    if (send && suppressSend) {
      const result = { error: SEND_NOT_DELIVERED_MESSAGE };
      // Answer EVERY send_user_message this round carried, not just the first: a strict provider
      // rejects the next assistant turn if any tool call from the prior turn is unanswered. Stamp
      // the refreshed activeGoalId and guard the audit insert (bookkeeping must never fail the
      // turn) — same contract as the central audit insert above.
      for (const s of toolCalls.filter((tc) => tc.name === 'send_user_message')) {
        const toolUseId = s.id || 'send_user_message';
        yield { type: 'tool_use', toolUseId, name: s.name, input: s.args };
        try {
          await db.insert(agentAudit).values({ userId: input.userId, goalId: activeGoalId ?? input.goalId ?? null, tool: s.name, input: s.args as object, result });
        } catch (err) {
          log.error({ err, userId: input.userId }, 'agent_audit insert failed; continuing turn');
        }
        yield { type: 'tool_result', toolUseId, name: s.name, result, transient: true };
        messages.push({ role: 'tool', toolCallId: s.id, name: s.name, result });
      }
    }

    // Flush queued corrective directives as ONE user turn after all tool results (keeps the
    // assistant turn's tool responses contiguous). Bracketed system-style, like SILENT_TURN_NUDGE.
    if (correctivePrompts.length > 0) {
      messages.push({ role: 'user', parts: [{ type: 'text', text: `[System: ${correctivePrompts.join(' ')}]` }] });
    }

    // Terminal send: a valid send_user_message becomes the turn's final event (chat only) —
    // unless it was suppressed above because a tool failed in the same round.
    if (send && !suppressSend) {
      const parsed = SendUserMessageInput.safeParse(send.args);
      if (parsed.success) {
        yield {
          type: 'final',
          text: parsed.data.text,
          form: parsed.data.form as StructuredForm | undefined,
          citations: citations.length > 0 ? citations : undefined,
          videos: videos.length > 0 ? videos : undefined,
          frames: frames.length > 0 ? frames : undefined,
          goalId: activeGoalId ?? null,
        };
        return;
      }
      // Invalid form OR empty/no-op args → surface a tool error so the model corrects; count
      // toward the cap. The empty-args case stays rejected (we never coerce it into a fake
      // reply) — but, like a write tool's forgiven first failure, the FIRST failure of this
      // signature is flagged `transient` (retryable) on the event wire; the chip UI no longer
      // renders statuses, so the flag is bookkeeping for event consumers only.
      const toolUseId = send.id || 'send_user_message';
      const result = { error: `invalid send_user_message: ${parsed.error.issues.map((i) => i.message).join('; ')}` };
      const sig = `send_user_message:${canonicalStringify(send.args)}`;
      const transient = (failedSignatures.get(sig) ?? 0) === 0;
      yield { type: 'tool_use', toolUseId, name: send.name, input: send.args };
      try {
        await db.insert(agentAudit).values({ userId: input.userId, goalId: activeGoalId ?? input.goalId ?? null, tool: send.name, input: send.args as object, result });
      } catch (err) {
        log.error({ err, userId: input.userId }, 'agent_audit insert failed; continuing turn');
      }
      yield { type: 'tool_result', toolUseId, name: send.name, result, transient };
      messages.push({ role: 'tool', toolCallId: send.id, name: send.name, result });
      const count = (failedSignatures.get(sig) ?? 0) + 1;
      failedSignatures.set(sig, count);
      if (count >= MAX_IDENTICAL_FAILURES) {
        log.warn({ userId: input.userId, tool: send.name, failures: count }, 'agent loop: send_user_message repeatedly invalid; stopping');
        yield { type: 'final', text: TRAINER_REPEATED_ERROR_MESSAGE, goalId: activeGoalId ?? null };
        return;
      }
    }
  }

  // Outer backstop: a model that loops without ever finalizing (e.g. endlessly calling a
  // succeeding non-terminal tool, never sending) would otherwise strand the user — the chat
  // route only persists `final` events, so a bare `error` yields an empty reply. End with a
  // graceful message so the user is never left without a response; any partial state (plan
  // items, etc.) already persisted independently. Chat gets the softer coach-voice recovery
  // copy (a momentary-hiccup message that invites a retry); a job (close_day) gets the generic
  // repeated-error message, and the deterministic day-summary backstop still writes a fallback.
  log.error({ userId: input.userId }, 'agent loop hit max iterations');
  yield {
    type: 'final',
    text: isChat ? writeRecoveryText() : TRAINER_REPEATED_ERROR_MESSAGE,
    goalId: activeGoalId ?? null,
  };
}
