import { describe, it, expect } from 'vitest';
import { parseYmd, ymdToUtcDate, formatYmd, addDays, mondayOf } from '@/lib/ymd';

describe('parseYmd', () => {
  it('splits a YYYY-MM-DD string into numeric parts', () => {
    expect(parseYmd('2026-05-22')).toEqual({ y: 2026, m: 5, d: 22 });
  });

  it('handles leading-zero months and days', () => {
    expect(parseYmd('2026-01-09')).toEqual({ y: 2026, m: 1, d: 9 });
  });
});

describe('ymdToUtcDate', () => {
  it('produces a Date anchored at UTC midnight', () => {
    const d = ymdToUtcDate('2026-05-22');
    expect(d.getUTCFullYear()).toBe(2026);
    expect(d.getUTCMonth()).toBe(4);
    expect(d.getUTCDate()).toBe(22);
    expect(d.getUTCHours()).toBe(0);
    expect(d.getUTCMinutes()).toBe(0);
  });
});

describe('formatYmd', () => {
  it('formats a UTC date as YYYY-MM-DD with zero-padding', () => {
    expect(formatYmd(new Date(Date.UTC(2026, 0, 1)))).toBe('2026-01-01');
  });

  it('zero-pads single-digit months and days', () => {
    expect(formatYmd(new Date(Date.UTC(2026, 8, 9)))).toBe('2026-09-09');
  });
});

describe('addDays', () => {
  it('adds a positive number of days within the same month', () => {
    expect(addDays('2026-05-22', 7)).toBe('2026-05-29');
  });

  it('subtracts days when n is negative', () => {
    expect(addDays('2026-05-22', -7)).toBe('2026-05-15');
  });

  it('crosses year boundaries', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('returns the same date when n is zero', () => {
    expect(addDays('2026-05-22', 0)).toBe('2026-05-22');
  });
});

describe('mondayOf', () => {
  it('returns the Monday of the week for a Friday', () => {
    // 2026-05-22 is a Friday.
    expect(mondayOf('2026-05-22')).toBe('2026-05-18');
  });

  it('treats Sunday as the end of the week (Monday of the prior Monday)', () => {
    // 2026-05-24 is a Sunday.
    expect(mondayOf('2026-05-24')).toBe('2026-05-18');
  });

  it('returns the same date when given a Monday', () => {
    // 2026-05-18 is a Monday.
    expect(mondayOf('2026-05-18')).toBe('2026-05-18');
  });

  it('crosses year boundaries', () => {
    // 2026-01-01 is a Thursday → Monday is 2025-12-29.
    expect(mondayOf('2026-01-01')).toBe('2025-12-29');
  });
});
