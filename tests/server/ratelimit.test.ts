import { describe, expect, it } from 'vitest';
import { rateLimit, __resetRateLimit, __trackedKeyCount } from '@/server/ratelimit';

describe('rateLimit (sliding window)', () => {
  it('allows up to `limit` then blocks, and recovers after the window', () => {
    __resetRateLimit();
    let t = 1_000;
    const opts = { limit: 2, windowMs: 1_000, now: () => t };
    expect(rateLimit('k', opts)).toBe(true);
    expect(rateLimit('k', opts)).toBe(true);
    expect(rateLimit('k', opts)).toBe(false); // 3rd in-window
    t = 2_001;
    expect(rateLimit('k', opts)).toBe(true); // window rolled off
  });
  it('keys are independent', () => {
    __resetRateLimit();
    const opts = { limit: 1, windowMs: 1_000, now: () => 1_000 };
    expect(rateLimit('a', opts)).toBe(true);
    expect(rateLimit('b', opts)).toBe(true);
    expect(rateLimit('a', opts)).toBe(false);
  });

  it('periodically sweeps long-dead keys so the map stays bounded', () => {
    __resetRateLimit();
    let t = 1_000;
    const opts = { limit: 100, windowMs: 1_000, now: () => t };
    // 1000 distinct one-shot keys accumulate (sweep fires once the 1000th call lands but
    // they're all fresh, so nothing is reclaimed yet).
    for (let i = 0; i < 1_000; i++) rateLimit(`ip-${i}`, opts);
    expect(__trackedKeyCount()).toBe(1_000);
    // Jump past the 1h TTL, then drive another batch to trigger the next sweep, which now
    // finds all 1000 originals dead and reclaims them. The map holds only live keys.
    t += 3_600_001;
    for (let i = 0; i < 1_000; i++) rateLimit(`live-${i}`, opts);
    expect(__trackedKeyCount()).toBe(1_000);
  });
});
