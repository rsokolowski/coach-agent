import { describe, it, expect } from 'vitest';
import {
  formatDuration,
  formatApproxMinutes,
  formatDistance,
  formatPace,
  formatUserDateTime,
  formatUserDate,
  formatUsd,
} from '@/lib/format';

describe('formatDuration', () => {
  it('keeps short holds in seconds', () => {
    expect(formatDuration(20)).toBe('20 s');
    expect(formatDuration(89)).toBe('89 s');
  });

  it('formats round minutes', () => {
    expect(formatDuration(1500)).toBe('25 min');
  });

  it('formats non-round minutes with seconds remainder', () => {
    expect(formatDuration(95)).toBe('1 min 35 s');
  });

  it('formats hours with minutes remainder', () => {
    expect(formatDuration(4200)).toBe('1 h 10 min');
    expect(formatDuration(7200)).toBe('2 h');
  });

  it('carries rounded-up minutes into hours (never "1 h 60 min")', () => {
    expect(formatDuration(7170)).toBe('2 h');
    expect(formatDuration(3590)).toBe('59 min 50 s');
  });
});

describe('formatDistance', () => {
  it('keeps sub-kilometer distances in meters', () => {
    expect(formatDistance(400)).toBe('400 m');
  });

  it('formats kilometers, trimming trailing zeros with Polish comma', () => {
    expect(formatDistance(120000)).toBe('120 km');
    expect(formatDistance(12500)).toBe('12,5 km');
  });
});

describe('formatPace', () => {
  it('formats whole-second paces', () => {
    expect(formatPace(330)).toBe('5:30 /km');
    expect(formatPace(300)).toBe('5:00 /km');
  });

  it('rounds to whole seconds without producing :60', () => {
    expect(formatPace(299.6)).toBe('5:00 /km');
    expect(formatPace(329.4)).toBe('5:29 /km');
  });
});

describe('formatUserDateTime', () => {
  it('renders in Europe/Warsaw, not UTC (CEST = UTC+2)', () => {
    const d = new Date('2026-06-10T10:12:00Z');
    expect(formatUserDateTime(d)).toBe('2026-06-10 12:12');
  });

  it('handles winter time (CET = UTC+1)', () => {
    const d = new Date('2026-01-10T10:12:00Z');
    expect(formatUserDateTime(d)).toBe('2026-01-10 11:12');
  });
});

describe('formatUserDate', () => {
  it('renders the Warsaw-local calendar date near midnight UTC', () => {
    const d = new Date('2026-06-09T23:30:00Z');
    expect(formatUserDate(d)).toBe('2026-06-10');
  });
});

describe('formatApproxMinutes', () => {
  it('renders sub-2-minute budgets in minutes, never seconds', () => {
    expect(formatApproxMinutes(1)).toBe('~1 min');
    expect(formatApproxMinutes(0)).toBe('~0 min');
  });

  it('renders typical budgets in minutes', () => {
    expect(formatApproxMinutes(10)).toBe('~10 min');
    expect(formatApproxMinutes(45)).toBe('~45 min');
  });

  it('renders hour-scale budgets via h + min', () => {
    expect(formatApproxMinutes(75)).toBe('~1 h 15 min');
  });
});

describe('formatUsd', () => {
  it('formats to 4 decimals with a $ prefix', () => {
    expect(formatUsd(0.0312)).toBe('$0.0312');
    expect(formatUsd(0)).toBe('$0.0000');
    expect(formatUsd(12.5)).toBe('$12.5000');
  });
});
