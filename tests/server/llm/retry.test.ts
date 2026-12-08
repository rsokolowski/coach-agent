import { describe, it, expect, vi, beforeEach } from 'vitest';
import { withRetry, withStreamRetry, isTransientLlmError } from '@/server/llm/retry';

// A sleep that resolves immediately so backoff never slows the suite, while still
// letting us assert the per-attempt delay the policy computed.
const noSleep = vi.fn(async () => {});

beforeEach(() => {
  noSleep.mockClear();
});

describe('isTransientLlmError', () => {
  it('treats 429 and the 5xx family as transient', () => {
    expect(isTransientLlmError({ code: 500, status: 'Internal Server Error' })).toBe(true);
    expect(isTransientLlmError({ status: 503 })).toBe(true);
    expect(isTransientLlmError({ code: 429 })).toBe(true);
    expect(isTransientLlmError({ status: 502 })).toBe(true);
    expect(isTransientLlmError({ status: 504 })).toBe(true);
  });

  it('treats Google API textual status codes as transient', () => {
    // The exact shape the Gemini SDK surfaced on the prod failure: a stringified body
    // with a nested INTERNAL status.
    const apiErr = new Error('{ "error": { "code": 500, "status": "INTERNAL" } }');
    expect(isTransientLlmError(apiErr)).toBe(true);
    expect(isTransientLlmError(new Error('model is UNAVAILABLE'))).toBe(true);
    expect(isTransientLlmError(new Error('RESOURCE_EXHAUSTED'))).toBe(true);
    expect(isTransientLlmError(new Error('The model is overloaded. Please try again later.'))).toBe(
      true,
    );
    expect(isTransientLlmError(new Error('rate limited'))).toBe(true);
  });

  it('treats deterministic 4xx client errors as NOT transient', () => {
    expect(isTransientLlmError({ code: 400, status: 'Bad Request' })).toBe(false);
    expect(isTransientLlmError({ status: 401 })).toBe(false);
    expect(isTransientLlmError({ status: 404 })).toBe(false);
    expect(isTransientLlmError(new Error('invalid argument: bad part'))).toBe(false);
  });

  it('treats low-level fetch/socket failures as transient, including via the cause chain', () => {
    // The GA @google/genai path uses bare fetch; a dropped connection surfaces like this.
    expect(isTransientLlmError(new TypeError('fetch failed'))).toBe(true);
    const wrapped = new TypeError('fetch failed', {
      cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
    });
    expect(isTransientLlmError(wrapped)).toBe(true);
    expect(isTransientLlmError(Object.assign(new Error('boom'), { code: 'ETIMEDOUT' }))).toBe(true);
    expect(isTransientLlmError(new Error('socket hang up'))).toBe(true);
  });

  it('classifies gRPC-style numeric codes by their textual status, not the number', () => {
    // gRPC code 14 = UNAVAILABLE: the small number is not an HTTP status, so the message wins.
    expect(isTransientLlmError({ code: 14, message: 'UNAVAILABLE: backend overloaded' })).toBe(
      true,
    );
    // A Postgres SQLSTATE must NOT be misread as an HTTP status, and isn't transient.
    expect(isTransientLlmError({ code: '23503', message: 'FK violation' })).toBe(false);
  });

  it('lets a real HTTP status win over a transient-sounding message', () => {
    expect(isTransientLlmError({ status: 400, message: 'temporarily unavailable, try again' })).toBe(
      false,
    );
  });

  it('does not over-match deterministic, status-less errors whose prose merely resembles a transient one', () => {
    // Lowercase English "unavailable"/"internal" in prose is not the uppercase API enum.
    expect(isTransientLlmError(new Error('this video is unavailable in your country'))).toBe(false);
    expect(isTransientLlmError(new Error('internal validation failed: bad field'))).toBe(false);
    // "try again" without "later" is a generic instruction, not the overload phrasing.
    expect(isTransientLlmError(new Error('invalid argument, try again with a real url'))).toBe(
      false,
    );
    // But the genuine overload phrasing still classifies as transient.
    expect(isTransientLlmError(new Error('The model is overloaded. Please try again later.'))).toBe(
      true,
    );
  });
});

describe('withRetry', () => {
  it('returns immediately when the operation succeeds on the first try', async () => {
    const fn = vi.fn(async () => 'ok');
    const out = await withRetry(fn, { sleep: noSleep, baseMs: 10 });
    expect(out).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(noSleep).not.toHaveBeenCalled();
  });

  it('retries a transient failure and returns the eventual success', async () => {
    let attempts = 0;
    const fn = vi.fn(async () => {
      attempts += 1;
      if (attempts < 3) throw { status: 500 };
      return 'recovered';
    });
    const out = await withRetry(fn, { retries: 3, baseMs: 10, sleep: noSleep });
    expect(out).toBe('recovered');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('gives up after retries are exhausted and throws the last error', async () => {
    const fn = vi.fn(async () => {
      throw { status: 503, message: 'still down' };
    });
    await expect(withRetry(fn, { retries: 2, baseMs: 10, sleep: noSleep })).rejects.toMatchObject({
      status: 503,
    });
    // 1 initial + 2 retries = 3 calls.
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('does not retry a non-transient error', async () => {
    const fn = vi.fn(async () => {
      throw { status: 400, message: 'bad request' };
    });
    await expect(withRetry(fn, { retries: 5, baseMs: 10, sleep: noSleep })).rejects.toMatchObject({
      status: 400,
    });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(noSleep).not.toHaveBeenCalled();
  });

  it('honors a custom isRetryable predicate', async () => {
    const fn = vi.fn(async () => {
      throw new Error('CUSTOM');
    });
    const isRetryable = (e: unknown) => e instanceof Error && e.message === 'CUSTOM';
    await expect(
      withRetry(fn, { retries: 2, baseMs: 10, sleep: noSleep, isRetryable }),
    ).rejects.toThrow('CUSTOM');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('calls onRetry once per retry with the attempt number, and backs off between tries', async () => {
    const onRetry = vi.fn();
    const sleep = vi.fn(async () => {});
    let attempts = 0;
    const fn = async () => {
      attempts += 1;
      if (attempts < 3) throw { status: 500 };
      return 'ok';
    };
    await withRetry(fn, { retries: 3, baseMs: 100, sleep, onRetry });
    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenNthCalledWith(1, expect.anything(), 1, expect.any(Number));
    expect(onRetry).toHaveBeenNthCalledWith(2, expect.anything(), 2, expect.any(Number));
    // Two backoff sleeps, both positive, the second no shorter than the first (exponential).
    expect(sleep).toHaveBeenCalledTimes(2);
    const delays = sleep.mock.calls as unknown as number[][];
    const firstDelay = delays[0]?.[0] ?? 0;
    const secondDelay = delays[1]?.[0] ?? 0;
    expect(firstDelay).toBeGreaterThan(0);
    expect(secondDelay).toBeGreaterThanOrEqual(firstDelay);
  });

  it('treats baseMs<=0 as a zero-delay backoff (used in tests)', async () => {
    const sleep = vi.fn(async () => {});
    let attempts = 0;
    const fn = async () => {
      attempts += 1;
      if (attempts < 2) throw { status: 500 };
      return 'ok';
    };
    await withRetry(fn, { retries: 2, baseMs: 0, sleep });
    expect(sleep).toHaveBeenCalledWith(0);
  });
});

describe('withStreamRetry', () => {
  async function drain<T>(it: AsyncIterable<T>): Promise<T[]> {
    const out: T[] = [];
    for await (const v of it) out.push(v);
    return out;
  }

  it('yields every event when the stream succeeds, with no retry', async () => {
    async function* ok() {
      yield 1;
      yield 2;
      yield 3;
    }
    const out = await drain(withStreamRetry(() => ok(), { sleep: noSleep }));
    expect(out).toEqual([1, 2, 3]);
    expect(noSleep).not.toHaveBeenCalled();
  });

  it('retries a transient error thrown before the first event, then succeeds', async () => {
    let attempts = 0;
    const start = () => {
      attempts += 1;
      const n = attempts;
      return (async function* () {
        if (n < 3) throw { status: 429 };
        yield 'a';
        yield 'b';
      })();
    };
    const out = await drain(withStreamRetry(start, { baseMs: 0, sleep: noSleep }));
    expect(out).toEqual(['a', 'b']);
    expect(attempts).toBe(3);
  });

  it('does NOT retry once an event has been yielded — a mid-stream error propagates', async () => {
    let attempts = 0;
    const start = () => {
      attempts += 1;
      return (async function* () {
        yield 'a';
        throw { status: 429 };
      })();
    };
    const out: string[] = [];
    await expect(
      (async () => {
        for await (const v of withStreamRetry(start, { baseMs: 0, sleep: noSleep })) out.push(v);
      })(),
    ).rejects.toMatchObject({ status: 429 });
    expect(out).toEqual(['a']);
    expect(attempts).toBe(1);
  });

  it('throws after exhausting retries on a persistent transient error', async () => {
    let attempts = 0;
    const start = () => {
      attempts += 1;
      return (async function* (): AsyncGenerator<string> {
        throw { status: 503 };
      })();
    };
    await expect(drain(withStreamRetry(start, { retries: 2, baseMs: 0, sleep: noSleep }))).rejects.toMatchObject({
      status: 503,
    });
    expect(attempts).toBe(3); // 1 initial + 2 retries
  });

  it('does not retry a non-transient error', async () => {
    let attempts = 0;
    const start = () => {
      attempts += 1;
      return (async function* (): AsyncGenerator<string> {
        throw { status: 400 };
      })();
    };
    await expect(drain(withStreamRetry(start, { retries: 3, baseMs: 0, sleep: noSleep }))).rejects.toMatchObject({
      status: 400,
    });
    expect(attempts).toBe(1);
  });

  it('finalizes the underlying stream when the consumer breaks early', async () => {
    let finalized = false;
    const start = () =>
      (async function* () {
        try {
          yield 'a';
          yield 'b';
        } finally {
          // Runs only if withStreamRetry propagates the consumer's early-return to this source.
          finalized = true;
        }
      })();
    for await (const v of withStreamRetry(start, { sleep: noSleep })) {
      void v;
      break; // consumer stops after the first event
    }
    expect(finalized).toBe(true);
  });
});
