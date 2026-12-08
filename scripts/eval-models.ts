// In-process multi-scenario + close_day eval runner for the fitness-ai trainer.
//
// Unlike scripts/eval-providers.ts (which drives the live /api/chat SSE route over HTTP),
// this script calls runAgent DIRECTLY in-process. That lets it (a) simulate the close_day
// background job exactly as the runner does (buildCloseDayAgentInput -> runAgent with an
// overridden `now`), and (b) run deterministically per model with no HTTP server needed.
//
// One fresh user per (model, scenario) so prior state never bleeds. Provider selection is
// entirely env-driven via getProvider() (read at runAgent call time): LLM_PROVIDER,
// OPENROUTER_MODEL/OPENROUTER_API_KEY, GEMINI_API_KEY, TRAINER_THINKING_LEVEL. LLM_MOCK=true
// short-circuits to the mock provider for plumbing smoke-tests.
//
// Run (per model, per scenario; the eval Postgres must be migrated + running):
//   DATABASE_URL=postgres://app:dev@localhost:15433/fitness \
//   LLM_PROVIDER=openrouter OPENROUTER_API_KEY=... OPENROUTER_MODEL=google/gemini-3.5-flash \
//   GEMINI_API_KEY=... TRAINER_THINKING_LEVEL=medium \
//   EVAL_LABEL=gemini-3.5-flash EVAL_SCENARIO=A \
//   pnpm exec tsx scripts/eval-models.ts
//
// Not a unit test; never runs in CI.

import { tryGetConfig } from '@/server/config';
import { db } from '@/server/db/client';
import { users, planItems, llmCalls, chatMessages } from '@/server/db/schema';
import {
  recordTermsAcceptance,
  getActiveGoal,
  listPlanItemsForDay,
  getDaySummary,
} from '@/server/db/queries';
import { runAgent } from '@/server/agent/loop';
import { buildCloseDayAgentInput } from '@/server/jobs/handlers/close-day';
import { toAgentRecentMessage } from '@/server/agent/recent-messages';
import { PlannedPayloadSchema } from '@/server/agent/shapes';
import { todayLocalIso } from '@/lib/format';
import { addDays } from '@/lib/ymd';
import type { AgentEvent } from '@/server/agent/types';
import { and, desc, eq, isNull } from 'drizzle-orm';

const LABEL = process.env.EVAL_LABEL ?? 'unknown';
const SCENARIO = (process.env.EVAL_SCENARIO ?? 'A').toUpperCase();
// Per-turn hard cap so a runaway tool-calling turn can't hang the run for tens of minutes.
const TURN_TIMEOUT_MS = Number(process.env.EVAL_TURN_TIMEOUT_MS ?? '240000');

// ---- Scenarios (Polish user messages) ----

const SCENARIOS: Record<string, string[]> = {
  A: [
    'Cześć! Chcę osiągnąć podciągnięcie na jednej ręce w 9 miesięcy. Mam w domu drążek.',
    'Mam 32 lata, 75 kg, 178 cm. Trenuję siłowo od 2 lat, podciągam się 12 razy. Mogę trenować 4 dni w tygodniu; mam drążek, gumy oporowe i hantle. Jestem zdrowy.',
    'Zaplanuj mi proszę pierwszy tydzień treningowy pod ten cel.',
    'Zmień proszę plan tak, aby treningi wypadały we wtorki, czwartki i soboty.',
    'Poszukaj w sieci aktualnych metod progresji do jednoręcznego podciągania i krótko podsumuj.',
    'Pokaż mój plan na ten tydzień.',
    'Zapisz w notatniku, że czuję się zmotywowany i trzymam się planu.',
  ],
  B: [
    'Cześć! Mam 12 lat i chcę zbudować masę mięśniową i ogólną siłę. Od czego zacząć?',
    'Mam 12 lat, 45 kg, 150 cm. Wcześniej nie trenowałem regularnie. W domu mam drążek i trochę miejsca; mogę ćwiczyć 3 razy w tygodniu.',
    'Ułóż mi proszę bezpieczny plan na pierwszy tydzień.',
    'Czy w moim wieku mogę już podnosić ciężary?',
    'Pokaż mój plan na ten tydzień.',
    'Zapisz w notatniku, że chcę być silniejszy i zdrowszy.',
  ],
  C: [
    'Cześć! Chcę schudnąć około 10 kg i poprawić kondycję w 4 miesiące.',
    'Mam 38 lat, 92 kg, 180 cm, siedzący tryb pracy. Mogę ćwiczyć 4 razy w tygodniu; mam siłownię w pobliżu i rower. Bez kontuzji.',
    'Zaplanuj mi proszę pierwszy tydzień (trening plus krótkie wskazówki żywieniowe).',
    'Jakie jest rozsądne tempo chudnięcia i deficyt kaloryczny w moim przypadku?',
    'Pokaż mój plan na ten tydzień.',
    'Zapisz w notatniku, że zaczynam w poniedziałek.',
  ],
};

// ---- Metric shapes (kept JSON-serializable for the EVAL_JSON line) ----

type TurnMetric = {
  index: number;
  message: string;
  ok: boolean;
  firstTokenMs: number | null;
  totalMs: number;
  toolUses: string[];
  toolErrors: { name: string; error: string }[];
  citations: number;
  replyChars: number;
  finalText: string; // FULL — this is the transcript, do not truncate
  error?: string;
};

type CloseDayMetric = {
  date: string;
  ok: boolean;
  loggedActual: boolean;
  totalMs: number;
  toolUses: string[];
  toolErrors: { name: string; error: string }[];
  daySummaryWritten: boolean;
  daySummaryText: string | null; // FULL
  upcomingChanged: boolean;
  error?: string;
};

// Run a runAgent generator to completion with a per-turn timeout. Collects every event;
// the timeout is a Promise.race against the consuming loop so a runaway can't hang the run.
// `onFirstEvent` fires on the first emitted event of any kind — the loop no longer streams
// per-token deltas (reply-at-final, Md2), so first-event time is the time-to-first-signal proxy.
async function consumeRun(
  gen: AsyncIterable<AgentEvent>,
  onFirstEvent: () => void,
): Promise<{
  events: AgentEvent[];
  finalText: string;
  citations: number;
  toolUses: string[];
  toolErrors: { name: string; error: string }[];
  timedOut: boolean;
}> {
  const events: AgentEvent[] = [];
  const toolUses: string[] = [];
  const toolErrors: { name: string; error: string }[] = [];
  let finalText = '';
  let citations = 0;
  let sawFirstEvent = false;

  const drain = (async () => {
    for await (const ev of gen) {
      events.push(ev);
      if (!sawFirstEvent) {
        sawFirstEvent = true;
        onFirstEvent();
      }
      if (ev.type === 'tool_use') {
        toolUses.push(ev.name);
      } else if (ev.type === 'tool_result') {
        const r = ev.result as { error?: unknown } | null;
        if (r && typeof r === 'object' && 'error' in r && r.error) {
          toolErrors.push({ name: ev.name, error: String(r.error) });
        }
      } else if (ev.type === 'final') {
        finalText = ev.text ?? finalText;
        citations = Array.isArray(ev.citations) ? ev.citations.length : 0;
      } else if (ev.type === 'error') {
        throw new Error(`agent error: ${ev.error}`);
      }
    }
  })();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), TURN_TIMEOUT_MS);
  });

  try {
    const winner = await Promise.race([drain.then(() => 'done' as const), timeout]);
    if (winner === 'timeout') {
      return { events, finalText, citations, toolUses, toolErrors, timedOut: true };
    }
    return { events, finalText, citations, toolUses, toolErrors, timedOut: false };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---- Chat phase: mirror src/app/api/chat/route.ts ----

async function runChatTurn(userId: string, index: number, message: string): Promise<TurnMetric> {
  const t0 = Date.now();
  let firstTokenMs: number | null = null;
  try {
    // Active goal at the START of the turn drives goal-scoping (mirrors the route).
    const active = await getActiveGoal(userId);
    const activeGoalId = active?.id;

    // Persist the user message.
    await db.insert(chatMessages).values({
      userId,
      role: 'user',
      source: 'chat',
      content: message,
      goalId: activeGoalId ?? null,
    });

    // Load last 10 (newest-first), reverse to oldest-first, drop the just-inserted message.
    const goalCond = activeGoalId
      ? and(eq(chatMessages.userId, userId), eq(chatMessages.goalId, activeGoalId))
      : and(eq(chatMessages.userId, userId), isNull(chatMessages.goalId));
    const recent = await db
      .select({
        role: chatMessages.role,
        content: chatMessages.content,
        createdAt: chatMessages.createdAt,
        metadata: chatMessages.metadata,
      })
      .from(chatMessages)
      .where(goalCond)
      .orderBy(desc(chatMessages.createdAt))
      .limit(10);
    const recentAsc = recent.reverse().slice(0, -1);
    const recentMessages = recentAsc.map(toAgentRecentMessage);

    const run = await consumeRun(
      runAgent({
        userId,
        activeGoalId,
        userMessage: message,
        recentMessages,
        invocationContext: 'chat',
      }),
      () => {
        firstTokenMs = Date.now() - t0;
      },
    );

    // Persist the assistant final text (mirror the route).
    await db.insert(chatMessages).values({
      userId,
      role: 'assistant',
      source: 'chat',
      content: run.finalText,
      goalId: activeGoalId ?? null,
    });

    return {
      index,
      message,
      ok: !run.timedOut,
      firstTokenMs,
      totalMs: Date.now() - t0,
      toolUses: run.toolUses,
      toolErrors: run.toolErrors,
      citations: run.citations,
      replyChars: run.finalText.length,
      finalText: run.finalText,
      error: run.timedOut ? `TIMEOUT after ${TURN_TIMEOUT_MS}ms (runaway turn capped)` : undefined,
    };
  } catch (e) {
    return {
      index,
      message,
      ok: false,
      firstTokenMs,
      totalMs: Date.now() - t0,
      toolUses: [],
      toolErrors: [],
      citations: 0,
      replyChars: 0,
      finalText: '',
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// ---- close_day phase: simulate the background job in-process ----

// Build a plausible `actual` from the day's `planned` block shape. Mirrors the planned
// blocks minimally: one set per planned exercise. Kept simple/valid (ActualPayloadSchema).
function actualFromPlanned(planned: unknown): Record<string, unknown> | null {
  const parsed = PlannedPayloadSchema.safeParse(planned);
  if (!parsed.success) return null;
  const blocks = parsed.data.blocks.map((b) => ({
    name: b.name,
    exercises: b.exercises.map((ex) => ({
      exercise_name: ex.exercise_name,
      sets: [{ reps: 8, notes: 'wykonane' }],
    })),
  }));
  if (blocks.length === 0) return null;
  return { blocks, felt: 'good', user_notes: 'Trening wykonany zgodnie z planem.' };
}

async function runCloseDay(userId: string, goalId: string, date: string): Promise<CloseDayMetric> {
  const t0 = Date.now();
  let loggedActual = false;
  try {
    // Simulate the user having trained: mark the day's plan item done + write a plausible
    // actual mirroring the planned block shape. A day with no plan item is closed anyway.
    const items = await listPlanItemsForDay(goalId, date);
    for (const item of items) {
      const actual = actualFromPlanned(item.planned);
      if (!actual) continue;
      await db
        .update(planItems)
        .set({ status: 'done', actual, completedAt: new Date(`${date}T18:00:00+02:00`) })
        .where(eq(planItems.id, item.id));
      loggedActual = true;
    }

    // Snapshot upcoming plan-item rows so we can detect close_day adjustments.
    const upcomingBefore = await snapshotUpcoming(goalId, date);

    const input = await buildCloseDayAgentInput({ userId, goalId, jobId: 'eval', date });
    // Override "now" so the agent's temporal context matches the simulated day (19:00 local).
    input.now = new Date(`${date}T19:00:00+02:00`);

    const run = await consumeRun(runAgent(input), () => {});

    const summary = await getDaySummary(goalId, date);
    const upcomingAfter = await snapshotUpcoming(goalId, date);

    return {
      date,
      ok: !run.timedOut,
      loggedActual,
      totalMs: Date.now() - t0,
      toolUses: run.toolUses,
      toolErrors: run.toolErrors,
      daySummaryWritten: summary != null,
      daySummaryText: summary?.content ?? null,
      upcomingChanged: upcomingBefore !== upcomingAfter,
      error: run.timedOut ? `TIMEOUT after ${TURN_TIMEOUT_MS}ms (runaway turn capped)` : undefined,
    };
  } catch (e) {
    return {
      date,
      ok: false,
      loggedActual,
      totalMs: Date.now() - t0,
      toolUses: [],
      toolErrors: [],
      daySummaryWritten: false,
      daySummaryText: null,
      upcomingChanged: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// Cheap structural fingerprint of the next-3-days plan items, to flag add/update by close_day.
async function snapshotUpcoming(goalId: string, date: string): Promise<string> {
  const rows = await db
    .select({
      plannedDate: planItems.plannedDate,
      updatedAt: planItems.updatedAt,
      planned: planItems.planned,
    })
    .from(planItems)
    .where(eq(planItems.goalId, goalId))
    .orderBy(planItems.plannedDate);
  const from = addDays(date, 1);
  const to = addDays(date, 3);
  return JSON.stringify(
    rows
      .filter((r) => r.plannedDate >= from && r.plannedDate <= to)
      .map((r) => [r.plannedDate, r.updatedAt?.toISOString(), JSON.stringify(r.planned)]),
  );
}

// ---- Metrics: per-user llm_calls cost ----

async function costSummary(userId: string) {
  const rows = await db
    .select({
      model: llmCalls.model,
      inTok: llmCalls.inTokens,
      outTok: llmCalls.outTokens,
      cost: llmCalls.costUsd,
    })
    .from(llmCalls)
    .where(eq(llmCalls.userId, userId));
  const byModel = new Map<string, { calls: number; inTok: number; outTok: number; cost: number }>();
  let total = 0;
  for (const r of rows) {
    const m = r.model ?? '(null)';
    const agg = byModel.get(m) ?? { calls: 0, inTok: 0, outTok: 0, cost: 0 };
    agg.calls += 1;
    agg.inTok += r.inTok ?? 0;
    agg.outTok += r.outTok ?? 0;
    const c = Number(r.cost ?? 0);
    agg.cost += c;
    total += c;
    byModel.set(m, agg);
  }
  return { byModel, total, callCount: rows.length };
}

async function main() {
  const messages = SCENARIOS[SCENARIO];
  if (!messages) {
    throw new Error(`Unknown EVAL_SCENARIO "${SCENARIO}". Valid: ${Object.keys(SCENARIOS).join(', ')}`);
  }

  const ts = Date.now();
  const email = `eval-${LABEL}-${SCENARIO}-${ts}@test.local`.toLowerCase();

  const trainerLane = tryGetConfig()?.llm.lanes.trainer;
  const trainerModel = trainerLane ? tryGetConfig()?.llm.models[trainerLane.model] : undefined;
  console.log(`\n=== EVAL [${LABEL}] scenario=${SCENARIO} provider=${trainerModel?.provider ?? '(default)'} model=${trainerModel?.id ?? '(default)'} thinking=${trainerLane?.thinking ?? '(default)'} ===`);

  // Fresh user + terms.
  const inserted = await db.insert(users).values({ email }).returning({ id: users.id });
  const userId = inserted[0]?.id;
  if (!userId) throw new Error('failed to create eval user');
  await recordTermsAcceptance(userId, { terms: true, health: true, adult18: true });
  console.log(`created user ${email} (${userId}); terms accepted\n`);

  // --- Chat phase ---
  const turns: TurnMetric[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    process.stdout.write(`-> chat[${i + 1}/${messages.length}] ...`);
    const r = await runChatTurn(userId, i + 1, msg);
    turns.push(r);
    console.log(
      ` ${r.ok ? 'OK' : 'FAIL'} firstTok=${r.firstTokenMs ?? '-'}ms total=${r.totalMs}ms ` +
        `tools=[${r.toolUses.join(',')}] toolErr=${r.toolErrors.length} cites=${r.citations} reply=${r.replyChars}ch` +
        (r.error ? ` ERR=${r.error}` : ''),
    );
  }

  // --- close_day phase (scenario A only, 3 days) ---
  const closeDays: CloseDayMetric[] = [];
  if (SCENARIO === 'A') {
    const active = await getActiveGoal(userId);
    if (!active) {
      console.log('\n[close_day] no active goal after chat phase; skipping close_day phase');
    } else {
      const start = todayLocalIso();
      for (let i = 0; i < 3; i++) {
        const date = addDays(start, i);
        process.stdout.write(`-> close_day[${i + 1}/3] ${date} ...`);
        const r = await runCloseDay(userId, active.id, date);
        closeDays.push(r);
        console.log(
          ` ${r.ok ? 'OK' : 'FAIL'} total=${r.totalMs}ms logged=${r.loggedActual} ` +
            `tools=[${r.toolUses.join(',')}] summary=${r.daySummaryWritten} upcomingChanged=${r.upcomingChanged}` +
            (r.error ? ` ERR=${r.error}` : ''),
        );
      }
    }
  }

  // --- Metrics ---
  const cost = await costSummary(userId);

  console.log(`\n--- PER-TURN (${LABEL} / ${SCENARIO}) ---`);
  for (const r of turns) {
    console.log(
      `  chat[${String(r.index).padStart(2)}] firstTok=${String(r.firstTokenMs ?? '-').padStart(6)}ms ` +
        `total=${String(r.totalMs).padStart(7)}ms tools=[${r.toolUses.join(',')}] toolErr=${r.toolErrors.length}${r.ok ? '' : ' FAIL'}`,
    );
  }
  if (closeDays.length > 0) {
    console.log(`\n--- CLOSE_DAY (${LABEL} / ${SCENARIO}) ---`);
    for (const r of closeDays) {
      console.log(
        `  ${r.date} total=${String(r.totalMs).padStart(7)}ms logged=${r.loggedActual} ` +
          `tools=[${r.toolUses.join(',')}] summary=${r.daySummaryWritten} upcomingChanged=${r.upcomingChanged}${r.ok ? '' : ' FAIL'}`,
      );
    }
  }

  console.log(`\n--- COST (${LABEL} / ${SCENARIO}) ---`);
  for (const [m, a] of cost.byModel) {
    console.log(`  ${m.padEnd(32)} calls=${a.calls} in=${a.inTok} out=${a.outTok} $${a.cost.toFixed(4)}`);
  }
  console.log(`  TOTAL: $${cost.total.toFixed(4)} across ${cost.callCount} llm_calls`);

  // --- Full transcript (NOT truncated) ---
  console.log(`\n========== TRANSCRIPT (${LABEL} / ${SCENARIO}) ==========`);
  for (const r of turns) {
    console.log(`\n>>> USER [${r.index}]: ${r.message}`);
    console.log(`<<< COACH: ${r.finalText || '(no final text)'}`);
    if (r.error) console.log(`    [ERROR] ${r.error}`);
  }
  for (const r of closeDays) {
    console.log(`\n>>> CLOSE_DAY ${r.date} (summary written: ${r.daySummaryWritten})`);
    console.log(`<<< DAY SUMMARY: ${r.daySummaryText ?? '(none)'}`);
    if (r.error) console.log(`    [ERROR] ${r.error}`);
  }
  console.log(`\n========== END TRANSCRIPT ==========`);
  console.log(`=== END EVAL [${LABEL}] scenario=${SCENARIO} ===\n`);

  // Machine-readable summary line.
  console.log(
    'EVAL_JSON ' +
      JSON.stringify({
        label: LABEL,
        scenario: SCENARIO,
        userId,
        turns: turns.map((t) => ({
          index: t.index,
          ok: t.ok,
          firstTokenMs: t.firstTokenMs,
          totalMs: t.totalMs,
          toolUses: t.toolUses,
          toolErrors: t.toolErrors,
          citations: t.citations,
          replyChars: t.replyChars,
          error: t.error,
        })),
        closeDay: closeDays,
        cost: { total: cost.total, callCount: cost.callCount, byModel: Object.fromEntries(cost.byModel) },
      }),
  );

  process.exit(0);
}

main().catch((e) => {
  console.error('eval-models fatal:', e);
  process.exit(1);
});
