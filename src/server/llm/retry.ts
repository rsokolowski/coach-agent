// Transient-error retry for LLM calls. Gemini (and the proxies in front of it) return
// short-lived 5xx / 429 errors that a second attempt usually clears; without a retry a
// single blip can poison a whole pipeline run (see the exercise-research permanent-failure
// bug). This is a generic helper — callers pick the retry count and backoff.

// HTTP statuses worth retrying: rate-limit (429) + the 5xx server-side family. Everything
// else (4xx client errors, auth) is deterministic, so retrying only wastes quota+latency.
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

// Transient conditions that surface as TEXT rather than a clean HTTP status. Two regexes so
// the UPPERCASE Google API status enums and the network errnos — which always arrive
// uppercase in real payloads — are matched case-sensitively, while free-prose phrasings are
// matched case-insensitively. (Without the split, the English words "internal"/"unavailable"
// in a deterministic error's prose would falsely trigger a retry.) The GA @google/genai path
// calls bare fetch(), so a dropped connection arrives as `TypeError: fetch failed` with
// `cause: { code: 'ECONNRESET' }` — hence the errno + fetch/socket coverage.
const RETRYABLE_TOKEN =
  /\b(?:INTERNAL|UNAVAILABLE|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|EPIPE|UND_ERR_[A-Z_]+)\b/;
const RETRYABLE_PHRASE =
  /internal error|service unavailable|overloaded|rate.?limit|too many requests|try again later|fetch failed|socket hang ?up|network (?:error|timeout)|connection (?:reset|closed|refused|terminated)/i;

// Pull an HTTP status (100–599) off an error if it exposes one. gRPC-style small numeric
// codes (8/13/14) and Postgres SQLSTATEs ('23503') are deliberately NOT read as HTTP
// statuses — they fall through to the text check, which classifies the transient ones by
// message ('UNAVAILABLE', 'ECONNRESET') rather than misreading the number.
function httpStatusOf(node: Record<string, unknown>): number | null {
  for (const key of ['status', 'code']) {
    const v = node[key];
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
    if (Number.isFinite(n) && n >= 100 && n < 600) return n;
  }
  return null;
}

// Flatten an error and its `cause` chain (the SDK, undici and drizzle all wrap the real
// failure) so a transient signal on an inner cause isn't missed. Bounded depth guards
// against cycles.
function errorChain(err: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let e: unknown = err;
  for (let depth = 0; depth < 5 && e != null && typeof e === 'object'; depth += 1) {
    out.push(e as Record<string, unknown>);
    e = (e as { cause?: unknown }).cause;
  }
  return out;
}

export function isTransientLlmError(err: unknown): boolean {
  const chain = errorChain(err);
  // An HTTP status anywhere in the chain is authoritative: a 400 is non-transient even if
  // its message reads "try again"; a 503 is transient regardless of wording.
  for (const node of chain) {
    const status = httpStatusOf(node);
    if (status !== null) return RETRYABLE_STATUS.has(status);
  }
  // No HTTP status: classify by the combined message + any string error codes in the chain
  // (plus the top-level value itself, which covers a bare string or Error).
  const top = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const text = chain
    .map((node) => {
      const msg = typeof node.message === 'string' ? node.message : '';
      const code = typeof node.code === 'string' ? node.code : '';
      return `${msg} ${code}`;
    })
    .join(' ');
  const combined = `${top} ${text}`;
  return RETRYABLE_TOKEN.test(combined) || RETRYABLE_PHRASE.test(combined);
}

export type RetryOpts = {
  // Additional attempts after the first (default 3 → up to 4 total calls).
  retries?: number;
  // Backoff base in ms; the wait before retry n is baseMs * 2^(n-1) with ±50% jitter.
  // baseMs <= 0 means no wait (used by tests to keep the suite fast).
  baseMs?: number;
  isRetryable?: (err: unknown) => boolean;
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void;
  sleep?: (ms: number) => Promise<void>;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Exponential backoff with ±50% jitter for the wait before the (attempt+1)-th retry.
// baseMs <= 0 → no wait (tests). Shared by withRetry and withStreamRetry so the curve
// can't drift between them.
function computeBackoff(baseMs: number, attempt: number): number {
  return baseMs <= 0 ? 0 : Math.round(baseMs * 2 ** attempt * (0.5 + Math.random() * 0.5));
}

export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOpts = {}): Promise<T> {
  const retries = opts.retries ?? 3;
  const baseMs = opts.baseMs ?? 500;
  const isRetryable = opts.isRetryable ?? isTransientLlmError;
  const sleep = opts.sleep ?? defaultSleep;

  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt === retries || !isRetryable(err)) throw err;
      const delay = computeBackoff(baseMs, attempt);
      opts.onRetry?.(err, attempt + 1, delay);
      await sleep(delay);
    }
  }
  // Unreachable: the loop's final iteration either returns or throws.
  throw lastErr;
}

// Retry wrapper for a STREAMING call (an async generator), e.g. the trainer turn. Unlike
// withRetry, a stream can't be blindly re-run once it has emitted output, so this only
// retries a transient failure raised BEFORE the first event — exactly the common case
// (a 429/5xx on the upstream request, which throws when the stream is first pulled, before
// any token). Once an event has been yielded the retry budget is spent: a mid-stream error
// propagates, because re-running would double-emit already-streamed content.
export async function* withStreamRetry<T>(
  start: () => AsyncIterable<T>,
  opts: RetryOpts = {},
): AsyncGenerator<T> {
  const retries = opts.retries ?? 3;
  const baseMs = opts.baseMs ?? 500;
  const isRetryable = opts.isRetryable ?? isTransientLlmError;
  const sleep = opts.sleep ?? defaultSleep;

  for (let attempt = 0; ; attempt += 1) {
    const iterator = start()[Symbol.asyncIterator]();
    let first: IteratorResult<T>;
    try {
      first = await iterator.next();
    } catch (err) {
      // The source generator finalized itself by throwing, so there is nothing to close here.
      if (attempt < retries && isRetryable(err)) {
        const delay = computeBackoff(baseMs, attempt);
        opts.onRetry?.(err, attempt + 1, delay);
        await sleep(delay);
        continue;
      }
      throw err;
    }
    // First event obtained cleanly — drain the rest. Errors past this point are NOT retried.
    // The finally closes the manually-driven source iterator (its .return() isn't called for
    // us) if the consumer breaks/returns early, so the underlying provider stream can't leak.
    try {
      if (first.done) return;
      yield first.value;
      while (true) {
        const next = await iterator.next();
        if (next.done) return;
        yield next.value;
      }
    } finally {
      await iterator.return?.();
    }
  }
}
