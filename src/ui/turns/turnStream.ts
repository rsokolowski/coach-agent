export type TurnEvent = { id: number; type: string; payload: unknown };
export type TurnTerminal = 'done' | 'failed' | 'timeout' | 'error';

// A block is the text between two `\n\n` delimiters. An event block has an `id:` line;
// a control block is just `data: {type,payload}`. Heartbeats (`: hb`) and malformed
// JSON → null (skip).
export function parseTurnBlock(
  block: string,
): { kind: 'event'; ev: TurnEvent } | { kind: 'control'; type: string; payload: unknown } | null {
  const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
  if (!dataLine) return null;
  let json: unknown;
  try {
    json = JSON.parse(dataLine.slice(6));
  } catch {
    return null;
  }
  if (typeof json !== 'object' || json === null) return null;
  const obj = json as Record<string, unknown>;
  if (block.split('\n').some((l) => l.startsWith('id: '))) {
    const id = Number(obj.id);
    if (!Number.isFinite(id)) return null; // garbled id → skip (never poison highWater with NaN)
    return { kind: 'event', ev: { id, type: String(obj.type), payload: obj.payload } };
  }
  return { kind: 'control', type: String(obj.type), payload: obj.payload };
}

function controlToTerminal(type: string, payload: unknown): TurnTerminal | null {
  if (type === 'end') {
    const status = (payload as { status?: string } | undefined)?.status;
    return status === 'done' || status === 'failed' ? status : null;
  }
  if (type === 'timeout' || type === 'error') return type;
  return null;
}

function controlAttempt(payload: unknown): number | null {
  const a = (payload as { attempt?: unknown } | undefined)?.attempt;
  return typeof a === 'number' && Number.isFinite(a) ? a : null;
}

// Read one connection to completion. Dedupes by id against `highWater` (mutated in place).
// `attemptTracker.attempt` carries the attempt this reader believes it's tailing across
// reconnects (mutated in place; sentinel 0 = "no attempt established yet"). A turn re-claim
// (B3) clears the prior attempt's events and re-runs with fresh higher ids, so dedupe-by-id
// alone would keep the stale render and stack the new attempt on top (§16 Md3). We detect the
// bump two ways and, on either, rewind `highWater` to 0 and fire `onReset` so the consumer
// drops the stale render before the new events arrive:
//   - a `reset{attempt}` control frame (the live connection's poll saw the bump), or
//   - a reconnect whose `hello{attempt}` is higher than the tracked attempt.
// The FIRST `hello` only establishes the baseline (tracker still at the 0 sentinel) — it never
// fires onReset. A same/lower attempt is ignored (a normal reconnect resumes from the cursor).
// Returns a terminal status if a terminal control frame arrived, else null (EOF → reconnect).
export async function consumeTurnConnection(
  resp: Response,
  highWater: { id: number },
  onEvent: (ev: TurnEvent) => void,
  onReset?: () => void,
  attemptTracker: { attempt: number } = { attempt: 0 },
  onActivity?: (phase: 'thinking' | 'writing') => void,
): Promise<TurnTerminal | null> {
  if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let terminal: TurnTerminal | null = null;
  const onAttempt = (next: number | null) => {
    if (next === null || next <= attemptTracker.attempt) return;
    const isBump = attemptTracker.attempt > 0; // first attempt only establishes the baseline
    attemptTracker.attempt = next;
    if (!isBump) return;
    highWater.id = 0; // rewind so the new attempt's lower-id events aren't deduped away
    onReset?.();
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop() ?? '';
    for (const block of blocks) {
      const parsed = parseTurnBlock(block);
      if (!parsed) continue;
      if (parsed.kind === 'event') {
        if (parsed.ev.id <= highWater.id) continue; // dedupe
        highWater.id = parsed.ev.id;
        onEvent(parsed.ev);
      } else if (parsed.type === 'hello' || parsed.type === 'reset') {
        onAttempt(controlAttempt(parsed.payload));
      } else if (parsed.type === 'activity') {
        // A live-turn pulse: no id (never advances the cursor) and not terminal. An unknown/
        // missing phase is dropped so a future phase can't mis-fire the working card.
        const phase = (parsed.payload as { phase?: unknown } | undefined)?.phase;
        if (phase === 'thinking' || phase === 'writing') onActivity?.(phase);
      } else {
        const t = controlToTerminal(parsed.type, parsed.payload);
        if (t) terminal = t;
      }
    }
  }
  return terminal;
}

// Resolves on timeout OR when `signal` aborts (whichever is first); clears its timer on abort.
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

const DEFAULT_DELAY_MS = (n: number): number => Math.min(1000 * 2 ** n, 15_000);

// Reconnect loop: open the stream, consume, and on a non-terminal close reopen with the
// advanced cursor (Last-Event-ID). Bounded exponential backoff between attempts, reset on
// progress. A *connection* failure (network error, non-ok response, or a non-terminal EOF)
// is NOT a turn-terminal — we keep retrying (capped backoff) so the live view self-heals
// when connectivity returns; only a server-sent terminal (end/timeout/error control frame)
// ends the loop via onTerminal. The loop is bounded by `signal` (the hook aborts on unmount
// / turnId change). A bounded give-up / poll-backstop policy is a wiring-phase concern.
export async function runResumableTurnStream(
  turnId: string,
  deps: {
    fetchImpl: typeof fetch;
    highWater: { id: number };
    onEvent: (ev: TurnEvent) => void;
    onTerminal: (status: TurnTerminal) => void;
    // Fired when an attempt bump is detected (a `reset` frame mid-stream, or a reconnect
    // whose `hello.attempt` is higher than tracked) — the consumer discards the stale
    // attempt's render before the new events apply (§16 Md3). The cursor is rewound here.
    onReset?: () => void;
    // The attempt baseline, tracked across reconnects (mutated in place; 0 = none yet). The
    // hook injects a persisted tracker so the baseline ALSO survives a full restart (e.g. a
    // visibilitychange→visible re-open reuses the same `highWater`): without persistence a
    // fresh tracker would re-see the (unchanged) hello.attempt as the baseline and miss a
    // re-claim that happened while hidden, stacking attempt-2 events on the stale render.
    // Defaults to a fresh tracker for standalone callers.
    attemptTracker?: { attempt: number };
    // Fired for each live-turn activity pulse (thinking/writing); forwarded to consumeTurnConnection.
    onActivity?: (phase: 'thinking' | 'writing') => void;
    signal: AbortSignal;
    delayMs?: (attempt: number) => number;
  },
): Promise<void> {
  const { highWater, signal, fetchImpl, onEvent, onTerminal, onReset, onActivity } = deps;
  const delayMs = deps.delayMs ?? DEFAULT_DELAY_MS;
  const attemptTracker = deps.attemptTracker ?? { attempt: 0 };
  let failures = 0;
  while (!signal.aborted) {
    let resp: Response | null = null;
    try {
      resp = await fetchImpl(`/api/turns/${turnId}/stream`, {
        headers: { 'Last-Event-ID': String(highWater.id) },
        signal,
      });
    } catch {
      if (signal.aborted) return;
    }

    if (resp && resp.ok) {
      const before = highWater.id;
      let terminal: TurnTerminal | null = null;
      let threw = false;
      // A reset rewinds highWater to 0, so id-progress alone can't tell "made progress" from
      // "stalled" on a post-reset connection. Count a reset as progress too.
      let didReset = false;
      try {
        terminal = await consumeTurnConnection(
          resp,
          highWater,
          onEvent,
          () => {
            didReset = true;
            onReset?.();
          },
          attemptTracker,
          onActivity,
        );
      } catch {
        if (signal.aborted) return;
        threw = true;
      }
      if (terminal) {
        onTerminal(terminal);
        return;
      }
      if (signal.aborted) return;
      if (!threw && (didReset || highWater.id > before)) {
        // Healthy resume: progress this connection. Reset backoff, reconnect after a short delay.
        failures = 0;
        await sleep(delayMs(0), signal);
        continue;
      }
      // A throw or a no-progress EOF falls through to the failure path.
    } else if (resp) {
      // Non-ok (404/401/5xx): drain the unread body so the connection can be reclaimed.
      await resp.body?.cancel().catch(() => {});
    }

    if (signal.aborted) return;
    failures += 1;
    await sleep(delayMs(failures), signal);
  }
}
