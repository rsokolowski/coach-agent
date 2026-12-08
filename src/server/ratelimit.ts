// In-process sliding-window limiter. One Node process (single VM) → adequate as an abuse
// backstop. NOT billing-grade: per-process, resets on redeploy. No Redis (see CLAUDE.md).
const hits = new Map<string, number[]>();

// Opportunistic sweep of fully-expired keys so the Map can't grow unbounded from the
// IP-keyed access-request limiter (one entry per distinct public IP). Runs ~every N calls
// instead of on a timer — no background interval to leak across a redeploy.
let callsSinceSweep = 0;
const SWEEP_EVERY = 1_000;

function sweep(now: number): void {
  for (const [k, arr] of hits) {
    // Keys carry heterogeneous windows; the access-request one (1h) is the longest, so an
    // entry untouched for >1h is certainly dead. Use that as a conservative TTL.
    if (arr.length === 0 || now - arr[arr.length - 1]! > 3_600_000) hits.delete(k);
  }
}

export function rateLimit(
  key: string,
  opts: { limit: number; windowMs: number; now?: () => number },
): boolean {
  const now = (opts.now ?? Date.now)();
  if (++callsSinceSweep >= SWEEP_EVERY) {
    callsSinceSweep = 0;
    sweep(now);
  }
  const cutoff = now - opts.windowMs;
  const arr = (hits.get(key) ?? []).filter((t) => t > cutoff);
  if (arr.length >= opts.limit) {
    hits.set(key, arr);
    return false;
  }
  arr.push(now);
  hits.set(key, arr);
  return true;
}

// Client IP behind the Cloudflare tunnel. The app binds to 127.0.0.1 only and CF always
// injects cf-connecting-ip, so these headers aren't client-spoofable in production; the
// x-forwarded-for fallback + 'unknown' sentinel only matter if ingress ever changes.
export function clientIp(headers: Headers): string {
  return (
    headers.get('cf-connecting-ip') ||
    headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

export function __resetRateLimit(): void {
  hits.clear();
  callsSinceSweep = 0;
}

// Test-only: number of tracked keys, to assert the sweep keeps the map bounded.
export function __trackedKeyCount(): number {
  return hits.size;
}
