import type { StructuredForm, Citation, FormAnswerDisplay, InlineVideoRef, InlineFrameRef } from '@/server/agent/types';
import type { TurnEvent } from '@/ui/turns/turnStream';

// A tool chip is a transient "while you wait" liveness marker, not a per-call log. Its only
// state is `settled` (its tool_result arrived → stop the spinner); success/failure is never
// surfaced. Chips are cleared entirely when the reply lands (final/error).
export type ToolChip = { name: string; settled?: boolean };

export type ChatItem =
  | {
      kind: 'user';
      text: string;
      formAnswers?: FormAnswerDisplay[];
      exerciseName?: string;
      photos?: { id: string }[];
      clip?: { id: string; mime: string };
      createdAt?: string;
    }
  | {
      kind: 'assistant';
      // The model's reply arrives only via `final` (it calls send_user_message). Empty
      // until then; the working card covers the gap.
      text: string;
      toolChips: ToolChip[];
      form?: StructuredForm;
      source?: 'chat' | 'proactive';
      citations?: Citation[];
      videos?: InlineVideoRef[];
      frames?: InlineFrameRef[];
      // An in-chat call-to-action anchored to this message (install PWA / enable
      // notifications). Rendered by CtaCard; the branches land in later tasks.
      cta?: 'install_pwa' | 'enable_notifications' | 'plan_ready';
      createdAt?: string;
      // The turn this live bubble is tailing. Set when the ack returns {turnId}; used to
      // reconcile against history so the persisted assistant row (which carries the same
      // turn_id) doesn't render a second copy. Undefined on proactive/history rows.
      turnId?: string;
      // The turn ended `failed`/`timeout`/`error` (F1): there is NO coach reply row (a hard
      // failure isn't a real reply). This bubble carries no `text` — the thread renders an
      // error notice + a retry affordance instead. `failedMessage` is the user's original
      // message text, restored to the composer on retry (the retry-preserves-text mechanism,
      // mirroring the D2 busy-reject restore).
      failed?: boolean;
      failedMessage?: string;
      // The StructuredForm this failed turn was ANSWERING (set only when the failed turn was a
      // form submission). On retry the form is re-presented for a clean re-answer, instead of
      // dumping the serialized "Form answers:" machine text into the composer (the JSON-gibberish
      // bug). Never set for a plain-text turn.
      failedForm?: StructuredForm;
      // Live turn pulse (working card): provider tokens are flowing. `at` is CLIENT receipt time
      // (clock-skew-proof); cleared on final/error. Never present on history rows.
      activity?: { phase: 'thinking' | 'writing'; at: string };
    };

export type ServerEvent =
  | { type: 'tool_use'; toolUseId: string; name: string; input: unknown }
  // The wire also carries the loop's `transient` retryable-failure flag on tool_result; the
  // chip UI no longer renders per-call status, so the client type deliberately omits it.
  | { type: 'tool_result'; toolUseId: string; name: string; result: unknown }
  | {
      type: 'final';
      text: string;
      form?: StructuredForm;
      citations?: Citation[];
      videos?: InlineVideoRef[];
      frames?: InlineFrameRef[];
      // A route may attach a CTA to the terminal `final` it emits after the run (e.g. the
      // chat route offers notifications once a comeback is fully reconciled). Carried onto
      // the finalized assistant item so CtaCard renders it live, without a reload.
      cta?: 'install_pwa' | 'enable_notifications' | 'plan_ready';
    }
  | { type: 'error'; error: string }
  | { type: 'activity'; phase: 'thinking' | 'writing' };

export type ChatRequestBody = {
  message: string;
  formAnswers?: FormAnswerDisplay[];
  photoIds?: string[];
  clipId?: string;
  exerciseContext?: { planItemId: string; exerciseName: string };
  // Idempotency key (§16 m7). sendChat generates one per logical send and reuses it on its
  // single network-error retry, so a lost ack re-attaches to the user's own in-flight turn
  // (the server looks it up) instead of a spurious 409 busy. A new compose gets a new key.
  requestId?: string;
};

// Shown in the assistant bubble when the stream fails — an in-band `error` event (a rare
// unexpected server throw; provider failures now end with a graceful `final` from the loop)
// or a client-side network/HTTP failure in useChatStream. Never leak the raw technical error
// (e.g. "429 Provider returned error") to the user. Polish, user-facing.
export const CHAT_STREAM_ERROR_TEXT =
  'Przepraszam, coś poszło nie tak z połączeniem. Spróbuj ponownie za chwilę.';

export function applyEvent(items: ChatItem[], ev: ServerEvent): ChatItem[] {
  const lastIdx = items.length - 1;
  const last = items[lastIdx];
  if (!last || last.kind !== 'assistant') return items;
  const updated = { ...last };
  switch (ev.type) {
    case 'tool_use': {
      // Consecutive-dedup: a repeat of the last chip's tool (e.g. a retry, or a plan build's
      // 6th set_plan_day) reuses that chip and re-animates it (clear `settled`) instead of
      // piling a new one — so A,A,B,A renders three chips: A, B, A (true chronology, no repeats).
      const chips = updated.toolChips;
      const lastChip = chips[chips.length - 1];
      updated.toolChips =
        lastChip && lastChip.name === ev.name
          ? chips.map((c, i) => (i === chips.length - 1 ? { name: c.name } : c))
          : [...chips, { name: ev.name }];
      break;
    }
    case 'tool_result':
      // Only mark the chip settled (stop its spinner). Success/failure is never surfaced —
      // the turn ends with a good reply or the existing failed-turn notice.
      updated.toolChips = updated.toolChips.map((c, i, arr) =>
        i === arr.length - 1 ? { ...c, settled: true } : c,
      );
      break;
    case 'final':
      updated.text = ev.text;
      updated.form = ev.form;
      updated.citations = ev.citations;
      updated.videos = ev.videos;
      updated.frames = ev.frames;
      // A CTA only ever rides the terminal `final` (the agent never sets it); attach it so
      // the card renders live. Leave a prior value untouched if this `final` carries none.
      if (ev.cta) updated.cta = ev.cta;
      // The reply landed — no more live pulse, and the chips (a transient wait affordance)
      // vanish so the settled bubble renders exactly like a reloaded history row (toolChips: []).
      updated.activity = undefined;
      updated.toolChips = [];
      break;
    case 'error':
      updated.text = updated.text.trim()
        ? `${updated.text}\n\n${CHAT_STREAM_ERROR_TEXT}`
        : CHAT_STREAM_ERROR_TEXT;
      // The error note renders in place of a reply — no live pulse, no lingering chips.
      updated.activity = undefined;
      updated.toolChips = [];
      break;
    case 'activity':
      updated.activity = { phase: ev.phase, at: new Date().toISOString() };
      break;
  }
  return [...items.slice(0, lastIdx), updated];
}

// The ack `POST /api/chat` returns. The runner runs the turn off-request; the client tails
// /api/turns/{turnId}/stream. `rejected` shapes mirror the ack route's gates: 'budget' (200,
// coach-voice give-up message) and 'busy' (409, active close_day or a concurrent 2nd chat hit
// the one-active index).
export type ChatAck =
  | { kind: 'turn'; turnId: string }
  | { kind: 'rejected-budget'; message: string }
  | { kind: 'rejected-busy' };

// Generate the idempotency key for one logical send. crypto.randomUUID is available in every
// browser we target and in jsdom; the `?.` keeps a hostile environment from throwing (the key
// is then absent → today's no-dedup behavior, never a crash).
function newRequestId(): string | undefined {
  return globalThis.crypto?.randomUUID?.();
}

// POST /api/chat and read the JSON ack. A 409 (busy) is NOT thrown — the ack route returns
// {rejected:'busy'} with a 409 status, so a non-OK JSON response is still a valid ack we must
// surface. A non-JSON response throws Error("HTTP <status>") so callers can render an error bubble.
//
// §16 m7 — lost-ack retry: the fetch is retried ONCE if it REJECTS (a network drop, i.e. no HTTP
// response — the lost-ack case), reusing the SAME requestId so the ack re-attaches to the turn the
// original POST may have committed instead of 409ing the user's own turn. The retry is safe because
// the ack route dedups by requestId: a re-sent request the server already ran re-attaches to that
// turn instead of double-running it. Only a network rejection is retried — an HTTP error response
// (any status, incl. 5xx) resolves the fetch and is handled below, not retried (avoids a retry
// storm). One retry, not a loop.
export async function sendChat(body: ChatRequestBody): Promise<ChatAck> {
  // Reuse a caller-supplied requestId if present (e.g. tests / a deliberate replay); otherwise
  // mint one. The SAME id rides both the first attempt and the single network-error retry.
  const requestId = body.requestId ?? newRequestId();
  const payload = JSON.stringify({ ...body, ...(requestId ? { requestId } : {}) });
  const doFetch = () =>
    fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    });
  let resp: Response;
  try {
    resp = await doFetch();
  } catch {
    // Network error (no response) — the lost-ack window. Retry exactly once with the same
    // requestId so the ack re-attaches (the ack route dedups by requestId). A second rejection
    // propagates — one retry, not a loop.
    resp = await doFetch();
  }
  const contentType = resp.headers?.get('content-type') ?? '';
  // The route always returns JSON; anything else is a hard failure.
  if (!contentType.includes('application/json')) throw new Error(`HTTP ${resp.status}`);
  const data = (await resp.json().catch(() => null)) as
    | { turnId?: string; rejected?: 'budget' | 'busy'; message?: string }
    | null;
  if (data && typeof data.turnId === 'string') return { kind: 'turn', turnId: data.turnId };
  if (data?.rejected === 'budget') return { kind: 'rejected-budget', message: data.message ?? '' };
  if (data?.rejected === 'busy' || resp.status === 409) return { kind: 'rejected-busy' };
  // A JSON body we don't recognize (or a non-ok JSON error) is a hard failure.
  throw new Error(`HTTP ${resp.status}`);
}

// Map a durable turn-stream event onto the ServerEvent applyEvent already renders. The
// runner appends each event as `appendJobEvent(jobId, attempt, ev.type, ev)`, so the frame's
// `payload` IS the original ServerEvent-shaped object — we forward it. The loop emits only
// tool_use/tool_result/final/error (reply-at-`final`), so those are all we map. Unknown/
// garbled payloads return null (skipped) so a future event type can't crash the live view.
export function turnEventToServerEvent(ev: TurnEvent): ServerEvent | null {
  const p = ev.payload;
  if (typeof p !== 'object' || p === null) return null;
  const obj = p as Record<string, unknown>;
  const type = typeof obj.type === 'string' ? obj.type : ev.type;
  switch (type) {
    case 'tool_use':
      return {
        type: 'tool_use',
        toolUseId: String(obj.toolUseId ?? ''),
        name: String(obj.name ?? ''),
        input: obj.input,
      };
    case 'tool_result':
      return {
        type: 'tool_result',
        toolUseId: String(obj.toolUseId ?? ''),
        name: String(obj.name ?? ''),
        result: obj.result,
      };
    case 'final':
      return {
        type: 'final',
        text: typeof obj.text === 'string' ? obj.text : '',
        form: obj.form as StructuredForm | undefined,
        citations: obj.citations as Citation[] | undefined,
        videos: obj.videos as InlineVideoRef[] | undefined,
        frames: obj.frames as InlineFrameRef[] | undefined,
        ...(obj.cta === 'install_pwa' || obj.cta === 'enable_notifications' || obj.cta === 'plan_ready'
          ? { cta: obj.cta }
          : {}),
      };
    case 'error':
      return { type: 'error', error: typeof obj.error === 'string' ? obj.error : 'błąd' };
    default:
      // Any other type is metadata we don't render live. Skip it rather than mis-render.
      return null;
  }
}

// POST /api/chat/reconcile (coach-opens comeback turn). The route enqueues a background
// comeback_turn (delivered by the proactive poller) and returns `{ turnId }`, or `{ skipped: true }`
// when no opener is due. `resume` selects the goal-aware resume opener server-side (user switched
// back to a long-paused goal); false keeps the generic comeback opener. A non-OK response degrades
// to `{ skipped: true }` — the banner is a no-op on failure (the user can retry it).
export async function ackReconcile(resume: boolean): Promise<{ turnId: string } | { skipped: true }> {
  const resp = await fetch('/api/chat/reconcile', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ resume }),
  });
  if (!resp.ok) return { skipped: true };
  return (await resp.json()) as { turnId: string } | { skipped: true };
}
