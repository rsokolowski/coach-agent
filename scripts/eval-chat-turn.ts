// One /api/chat turn over the real route (HTTP), for the subagent-driven trainer playthrough.
// Stateless: re-derives the session cookie via dev-login each call (the user + chat history
// persist by email). Prints a JSON line describing the coach's reply.
//
//   text turn:   --email X --message "Cześć! ..."
//   form turn:   --email X --answers '{"goal":{"value":"..."},"days":{"value":4}}'
//                (auto-serialized to the canonical "Form answers:" text the LLM reads)
//
// The turn runs off-request: POST /api/chat returns a JSON ack `{ turnId }` (or `{ rejected }`);
// the turn runs as a background job and we TAIL its events at GET /api/turns/{turnId}/stream via
// the SAME parser the UI uses (consumeTurnConnection). Same agent, same artifacts.
// Infra anomalies it reports rather than hides (so an eval doubles as an infra probe):
// `rejected` budget/busy, a turn that ran under attempt>1 (a recovery re-claim — surfaced via
// the tail's attempt tracker, incl. a re-claim that landed before we connected), a stream
// `timeout`/`error`/`failed` terminal, and a degraded reply (the coach's error-fallback copy,
// which the durable path substitutes for an otherwise-empty bubble).
//
// Run (eval stack up):
//   EVAL_BASE=http://localhost:3100 \
//   pnpm exec tsx scripts/eval-chat-turn.ts --email persona@flashlite.local --message "..."

import { serializeAnswersText } from '@/ui/chat/formAnswers';
import { consumeTurnConnection } from '@/ui/turns/turnStream';

const BASE = process.env.EVAL_BASE ?? 'http://localhost:3100';
const SESSION_COOKIE = 'authjs.session-token';
// Above the server's per-turn budget (TURN_MAX_MS, default 300_000 = 5 min) so a legitimately
// long turn completes instead of being aborted and mis-reported as a runaway timeout; still
// well under the tail's 2×TURN_MAX_MS stream budget.
const TURN_TIMEOUT_MS = Number(process.env.EVAL_TURN_TIMEOUT_MS ?? '360000');
// Distinctive fragment of the coach's CHAT_ERROR_FALLBACK_MESSAGE (chat-turn.ts / route.ts).
// The durable path masks an empty/failed turn with that copy, so a `done` turn always carries
// text — matching this fragment is how we still surface the "empty bubble" class. Keep in sync.
const DEGRADED_FALLBACK_FRAGMENT = 'nie dokończyłem odpowiedzi';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function devLogin(email: string): Promise<string> {
  const res = await fetch(`${BASE}/api/dev/login?email=${encodeURIComponent(email)}`, {
    redirect: 'manual',
  });
  const cookies = res.headers.getSetCookie?.() ?? [];
  for (const c of cookies) {
    const m = c.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`));
    if (m && m[1]) return m[1];
  }
  throw new Error(`dev-login did not set ${SESSION_COOKIE} (status ${res.status})`);
}

async function main() {
  const email = (arg('email') ?? '').toLowerCase();
  if (!email) throw new Error('missing --email');

  const answersRaw = arg('answers');
  let message = arg('message') ?? '';
  let formAnswers: Array<{ key: string; label: string; value: unknown; note?: string }> | undefined;
  if (answersRaw) {
    const answers = JSON.parse(answersRaw) as Record<string, { value: unknown; note?: string }>;
    // What the LLM actually reads. No form object here (only --answers), so unlike prod this
    // can't enumerate unanswered questions as "(no answer)" — pass them explicitly in --answers
    // (e.g. {"injuries":{"value":""}}) when a scenario needs to exercise skip handling.
    message = serializeAnswersText(answers);
    formAnswers = Object.entries(answers).map(([key, a]) => ({
      key,
      label: key,
      value: a.value,
      ...(a.note ? { note: a.note } : {}),
    })); // display-only metadata copy
  }
  if (!message.trim()) throw new Error('nothing to send: provide --message or --answers');

  const cookie = await devLogin(email);
  const t0 = Date.now();
  let toolUses: string[] = [];
  let toolErrors: { name: string; error: string }[] = [];
  let finalText = '';
  let form: unknown = null;
  let citations = 0;
  let videos = 0;
  let goalId: string | null = null;
  let errorMsg: string | undefined;

  // Turn bookkeeping.
  let turnId: string | null = null;
  let rejected: 'budget' | 'busy' | null = null;
  let attempts = 1; // the attempt the turn ran under (>1 = a recovery re-claim happened)
  let endStatus: string | null = null;
  let streamTimeout = false;

  // Apply one flat agent event (the tail frame nests it under `payload`).
  const applyEvent = (ev: Record<string, unknown>) => {
    const type = ev.type as string | undefined;
    if (type === 'tool_use') {
      toolUses.push(ev.name as string);
    } else if (type === 'tool_result') {
      const r = ev.result as { error?: unknown } | null;
      if (r && typeof r === 'object' && 'error' in r && r.error) {
        toolErrors.push({ name: ev.name as string, error: String(r.error) });
      }
    } else if (type === 'final') {
      finalText = (ev.text as string | undefined) ?? finalText;
      form = ev.form ?? null;
      citations = Array.isArray(ev.citations) ? ev.citations.length : 0;
      videos = Array.isArray(ev.videos) ? ev.videos.length : 0;
      goalId = (ev.goalId as string | null | undefined) ?? null;
    } else if (type === 'error') {
      errorMsg = `agent error: ${ev.error}`;
    }
  };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TURN_TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${cookie}` },
      body: JSON.stringify({ message, ...(formAnswers ? { formAnswers } : {}) }),
      signal: ctrl.signal,
    });
    // 409 is the "busy" ack (a JSON body), not a transport error — let it through.
    if (!res.ok && res.status !== 409) {
      throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }

    // POST /api/chat returns a JSON ack; the turn runs off-request.
    const ack = (await res.json()) as {
      turnId?: string;
      rejected?: 'budget' | 'busy';
      message?: string;
    };
    if (ack.rejected) {
      rejected = ack.rejected;
      // budget rejection carries a coach-voice message (rendered as the reply in prod).
      if (ack.rejected === 'budget' && ack.message) finalText = ack.message;
      errorMsg = `rejected: ${ack.rejected}`;
    } else if (ack.turnId) {
      turnId = ack.turnId;
      const tail = await fetch(`${BASE}/api/turns/${encodeURIComponent(ack.turnId)}/stream`, {
        headers: { cookie: `${SESSION_COOKIE}=${cookie}` },
        signal: ctrl.signal,
      });
      // Reuse the UI's wire-format reader: it splits frames, discriminates event vs control
      // by the SSE `id:` line, dedupes by id, tracks the attempt across hello/reset, and
      // returns the terminal status. `attemptTracker.attempt` ends at the attempt the turn
      // actually ran under — so a re-claim that landed BEFORE we connected (a higher
      // `hello.attempt`) is surfaced too, not just a mid-stream `reset`.
      const highWater = { id: 0 };
      const attemptTracker = { attempt: 0 };
      const terminal = await consumeTurnConnection(
        tail,
        highWater,
        (ev) => applyEvent(ev.payload as Record<string, unknown>),
        () => {
          // A mid-stream re-claim replays the new attempt from scratch — drop the dead
          // attempt's accumulated events so we report only the surviving attempt's reply.
          toolUses = [];
          toolErrors = [];
          finalText = '';
          form = null;
          citations = 0;
          videos = 0;
          goalId = null;
        },
        attemptTracker,
      );
      attempts = Math.max(1, attemptTracker.attempt);
      if (terminal === 'done' || terminal === 'failed') endStatus = terminal;
      if (terminal === 'failed') errorMsg = errorMsg ?? 'turn ended failed';
      if (terminal === 'timeout') {
        streamTimeout = true;
        errorMsg = errorMsg ?? 'stream timeout (turn exceeded the per-connection budget)';
      }
      if (terminal === 'error') errorMsg = errorMsg ?? 'stream error frame';
      if (terminal === null) errorMsg = errorMsg ?? 'tail closed without a terminal frame';
    } else {
      throw new Error(`unexpected ack: ${JSON.stringify(ack).slice(0, 200)}`);
    }
  } catch (e) {
    const aborted = e instanceof Error && (e.name === 'AbortError' || /abort/i.test(e.message));
    errorMsg = aborted
      ? `TIMEOUT after ${TURN_TIMEOUT_MS}ms (runaway turn capped)`
      : e instanceof Error
        ? e.message
        : String(e);
  } finally {
    clearTimeout(timer);
  }

  // Degraded turn: the coach returned its error-fallback copy (an empty/failed turn the durable
  // path masks behind non-empty text) — fail loudly so the eval flags it instead of treating the
  // apology as a real reply. Also catches a literally-empty done turn defensively.
  if (!errorMsg && finalText.includes(DEGRADED_FALLBACK_FRAGMENT)) {
    errorMsg = 'degraded turn (coach returned the error-fallback reply)';
  } else if (!errorMsg && endStatus === 'done' && !finalText && !form) {
    errorMsg = 'empty final on done turn (possible empty-bubble delivery bug)';
  }

  console.log(
    JSON.stringify({
      ok: !errorMsg,
      path: 'durable',
      turnId,
      rejected,
      attempts,
      endStatus,
      streamTimeout,
      totalMs: Date.now() - t0,
      finalText,
      form,
      toolUses,
      toolErrors,
      citations,
      videos,
      goalId,
      error: errorMsg,
    }),
  );
  process.exit(0); // status carried in JSON `ok`; never break the driver's Bash call
}

main().catch((e) => {
  console.error('eval-chat-turn fatal:', e);
  process.exit(1);
});
