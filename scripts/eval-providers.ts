// Real-LLM validation driver for the trainer provider switch.
//
// Drives a locally-running app instance (next dev/start) through a realistic onboarding +
// chat workflow over the real /api/chat SSE endpoint, against whatever provider/model the
// app was started with (LLM_PROVIDER/OPENROUTER_MODEL). Records per-turn latency (first
// token + total), the tool calls the agent made, the assistant reply, and the rolling
// llm_calls cost for the eval user. Resilient to non-deterministic model output: it only
// sends messages and observes — it asserts nothing about exact wording.
//
// Run (per provider; the app must already be running with that provider's env):
//   DATABASE_URL=postgres://app:dev@localhost:15433/fitness \
//   EVAL_BASE=http://localhost:3100 EVAL_EMAIL=eval-grok@test.local EVAL_LABEL=grok-4.3 \
//   pnpm exec tsx scripts/eval-providers.ts
//
// Not a unit test; never runs in CI. Mocked tests live under tests/.

import { db } from '@/server/db/client';
import { users, llmCalls } from '@/server/db/schema';
import { recordTermsAcceptance } from '@/server/db/queries';
import { eq } from 'drizzle-orm';

const BASE = process.env.EVAL_BASE ?? 'http://localhost:3100';
const EMAIL = (process.env.EVAL_EMAIL ?? 'eval@test.local').toLowerCase();
const LABEL = process.env.EVAL_LABEL ?? 'unknown';
const SESSION_COOKIE = 'authjs.session-token';
// Per-turn hard cap so a runaway tool-calling turn can't hang the run for tens of minutes.
const TURN_TIMEOUT_MS = Number(process.env.EVAL_TURN_TIMEOUT_MS ?? '240000');

type Scenario = { label: string; message: string };

// A reasonable onboarding + chat workflow for a Polish calisthenics goal.
const SCENARIOS: Scenario[] = [
  {
    label: 'onboarding-goal',
    message:
      'Cześć! Chcę zacząć trenować z Tobą. Mój cel to podciągnięcie na jednej ręce ' +
      'w ciągu 9 miesięcy. Mam w domu drążek do podciągania.',
  },
  {
    label: 'onboarding-profile',
    message:
      'Mam 32 lata, ważę 75 kg, mam 178 cm wzrostu. Trenuję siłowo od około 2 lat, ' +
      'podciągam się teraz maksymalnie 12 razy w serii. Jestem zdrowy, bez kontuzji.',
  },
  {
    label: 'plan-week',
    message: 'Zaplanuj mi proszę pierwszy tydzień treningowy pod ten cel.',
  },
  {
    label: 'web-search',
    message:
      'Poszukaj w sieci aktualnych wskazówek dotyczących progresji do jednoręcznego ' +
      'podciągania (np. ćwiczenia ekscentryczne, archer pull-ups) i podsumuj krótko po polsku.',
  },
  { label: 'plan-read', message: 'Pokaż mi, co mam zaplanowane na ten tydzień.' },
  {
    label: 'workbook',
    message:
      'Zapisz proszę w notatniku, że dziś czuję się zmotywowany i chcę trzymać się planu.',
  },
];

type TurnResult = {
  label: string;
  ok: boolean;
  firstTokenMs: number | null;
  totalMs: number;
  toolCalls: string[];
  citations: number;
  replyChars: number;
  replyPreview: string;
  error?: string;
};

async function devLogin(): Promise<string> {
  const res = await fetch(`${BASE}/api/dev/login?email=${encodeURIComponent(EMAIL)}`, {
    redirect: 'manual',
  });
  const cookies = res.headers.getSetCookie?.() ?? [];
  for (const c of cookies) {
    const m = c.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`));
    if (m && m[1]) return m[1];
  }
  throw new Error(`dev-login did not set ${SESSION_COOKIE} (status ${res.status})`);
}

async function acceptTerms(): Promise<string> {
  const row = (await db.select().from(users).where(eq(users.email, EMAIL)).limit(1))[0];
  if (!row) throw new Error(`user ${EMAIL} not found after dev-login`);
  await recordTermsAcceptance(row.id, { terms: true, health: true, adult18: true });
  return row.id;
}

// One chat turn: POST the message, parse the SSE stream, time it, collect events.
async function runTurn(cookie: string, s: Scenario): Promise<TurnResult> {
  const t0 = Date.now();
  let firstTokenMs: number | null = null;
  const toolCalls: string[] = [];
  let replyText = '';
  let citations = 0;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TURN_TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${cookie}` },
      body: JSON.stringify({ message: s.message }),
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) {
      return {
        label: s.label, ok: false, firstTokenMs: null, totalMs: Date.now() - t0,
        toolCalls, citations, replyChars: 0, replyPreview: '',
        error: `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`,
      };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const line = frame.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue; // heartbeat ': hb' or comment
        const ev = JSON.parse(line.slice(6));
        // The stream emits no per-token deltas (reply-at-final, Md2); the reply lands on
        // `final`. First-event time is the time-to-first-signal proxy now that there's no
        // first delta to time off of.
        if (firstTokenMs === null) firstTokenMs = Date.now() - t0;
        if (ev.type === 'tool_use') {
          toolCalls.push(ev.name);
        } else if (ev.type === 'final') {
          replyText = ev.text ?? replyText;
          citations = Array.isArray(ev.citations) ? ev.citations.length : 0;
        } else if (ev.type === 'error') {
          return {
            label: s.label, ok: false, firstTokenMs, totalMs: Date.now() - t0,
            toolCalls, citations, replyChars: replyText.length,
            replyPreview: replyText.slice(0, 160), error: `agent error: ${ev.error}`,
          };
        }
      }
    }
    return {
      label: s.label, ok: true, firstTokenMs, totalMs: Date.now() - t0, toolCalls,
      citations, replyChars: replyText.length, replyPreview: replyText.slice(0, 220),
    };
  } catch (e) {
    const aborted = e instanceof Error && (e.name === 'AbortError' || /abort/i.test(e.message));
    return {
      label: s.label, ok: false, firstTokenMs, totalMs: Date.now() - t0, toolCalls,
      citations, replyChars: replyText.length, replyPreview: replyText.slice(0, 160),
      error: aborted ? `TIMEOUT after ${TURN_TIMEOUT_MS}ms (runaway turn capped)` : (e instanceof Error ? e.message : String(e)),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function costSummary(userId: string) {
  const rows = await db
    .select({ model: llmCalls.model, inTok: llmCalls.inTokens, outTok: llmCalls.outTokens, cost: llmCalls.costUsd })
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
  console.log(`\n=== EVAL [${LABEL}] base=${BASE} email=${EMAIL} ===`);
  const cookie = await devLogin();
  const userId = await acceptTerms();
  console.log(`logged in userId=${userId}; terms accepted\n`);

  const results: TurnResult[] = [];
  for (const s of SCENARIOS) {
    process.stdout.write(`-> [${s.label}] ...`);
    const r = await runTurn(cookie, s);
    results.push(r);
    console.log(
      ` ${r.ok ? 'OK' : 'FAIL'} firstTok=${r.firstTokenMs ?? '-'}ms total=${r.totalMs}ms ` +
        `tools=[${r.toolCalls.join(',')}] cites=${r.citations} reply=${r.replyChars}ch` +
        (r.error ? ` ERR=${r.error}` : ''),
    );
    if (r.replyPreview) console.log(`     reply: ${r.replyPreview.replace(/\n/g, ' ')}`);
  }

  const cost = await costSummary(userId);
  console.log(`\n--- LATENCY (${LABEL}) ---`);
  for (const r of results) {
    console.log(`  ${r.label.padEnd(20)} firstTok=${String(r.firstTokenMs ?? '-').padStart(6)}ms total=${String(r.totalMs).padStart(7)}ms ${r.ok ? '' : 'FAIL'}`);
  }
  console.log(`\n--- COST (${LABEL}) ---`);
  for (const [m, a] of cost.byModel) {
    console.log(`  ${m.padEnd(28)} calls=${a.calls} in=${a.inTok} out=${a.outTok} $${a.cost.toFixed(4)}`);
  }
  console.log(`  TOTAL spend for ${LABEL} user: $${cost.total.toFixed(4)} across ${cost.callCount} llm_calls`);
  console.log(`=== END EVAL [${LABEL}] ===\n`);

  // Machine-readable line for aggregation.
  console.log('EVAL_JSON ' + JSON.stringify({ label: LABEL, results, cost: { total: cost.total, callCount: cost.callCount } }));
  process.exit(0);
}

main().catch((e) => {
  console.error('eval driver fatal:', e);
  process.exit(1);
});
