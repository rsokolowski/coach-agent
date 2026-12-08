import { describe, it, expect } from 'vitest';
import { daysBetweenIso } from '@/lib/format';

describe('daysBetweenIso', () => {
  it('counts whole days forward', () => {
    expect(daysBetweenIso('2026-06-29', '2026-07-02')).toBe(3);
  });
  it('is 1 for the next day', () => {
    expect(daysBetweenIso('2026-06-29', '2026-06-30')).toBe(1);
  });
  it('is 0 for the same day', () => {
    expect(daysBetweenIso('2026-06-29', '2026-06-29')).toBe(0);
  });
  it('crosses a month boundary correctly', () => {
    expect(daysBetweenIso('2026-01-30', '2026-02-02')).toBe(3);
  });
});
