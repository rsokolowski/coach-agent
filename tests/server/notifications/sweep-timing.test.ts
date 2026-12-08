import { it, expect } from 'vitest';
import { dueSweeps } from '@/server/notifications/sweep';

// Europe/Warsaw is UTC+2 in June. So 2026-06-20 20:30 local == 18:30Z; 08:00 local == 06:00Z.
const FRESH = { lastEvening: null, lastMorning: null };

it('evening slot at 20:30 nags about yesterday (D-1)', () => {
  const now = new Date('2026-06-20T18:30:00Z'); // 20:30 Warsaw
  const { runs } = dueSweeps(now, { lastEvening: null, lastMorning: '2026-06-20' });
  expect(runs).toEqual([{ kind: 'missed_report_evening', missedDate: '2026-06-19' }]);
});

it('morning slot at 08:00 nags about two days ago (D-2)', () => {
  const now = new Date('2026-06-20T06:00:00Z'); // 08:00 Warsaw
  const { runs } = dueSweeps(now, FRESH);
  expect(runs).toEqual([{ kind: 'missed_report_morning', missedDate: '2026-06-18' }]);
});

it('does nothing before 08:00', () => {
  const now = new Date('2026-06-20T05:00:00Z'); // 07:00 Warsaw
  const { runs } = dueSweeps(now, FRESH);
  expect(runs).toEqual([]);
});

it('does not refire a slot already run today', () => {
  const now = new Date('2026-06-20T19:00:00Z'); // 21:00 Warsaw
  const { runs } = dueSweeps(now, { lastEvening: '2026-06-20', lastMorning: '2026-06-20' });
  expect(runs).toEqual([]);
});

it('updates next state for the slots it ran', () => {
  const now = new Date('2026-06-20T18:30:00Z'); // 20:30 Warsaw
  const { next } = dueSweeps(now, { lastEvening: null, lastMorning: '2026-06-20' });
  expect(next).toEqual({ lastEvening: '2026-06-20', lastMorning: '2026-06-20' });
});
