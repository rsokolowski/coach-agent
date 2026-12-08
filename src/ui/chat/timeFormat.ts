import { formatUserDate, USER_TZ } from '@/lib/format';

// All chat timestamps render in the user's timezone (hardcoded Europe/Warsaw,
// same constant the agent context uses — see CLAUDE.md "Time and locale").
// Formatters are module-level: construction loads locale data and ChatThread
// calls these per item per render (which happens on every SSE delta).

const timeFmt = new Intl.DateTimeFormat('pl-PL', {
  hour: '2-digit',
  minute: '2-digit',
  timeZone: USER_TZ,
});

const dividerFmt = new Intl.DateTimeFormat('pl-PL', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  timeZone: USER_TZ,
});

export function formatTimeHM(iso: string): string {
  return timeFmt.format(new Date(iso));
}

export function formatDateDivider(iso: string): string {
  return dividerFmt.format(new Date(iso));
}

// Local-date key for grouping messages into days. ChatThread calls this 2×/item
// per render during streaming, so memoize by ISO string (the values are stable).
const dayKeyCache = new Map<string, string>();

export function localDayKey(iso: string): string {
  const cached = dayKeyCache.get(iso);
  if (cached !== undefined) return cached;
  const key = formatUserDate(new Date(iso));
  // Bound the cache so a long-lived session can't leak unbounded distinct keys.
  if (dayKeyCache.size > 2000) dayKeyCache.clear();
  dayKeyCache.set(iso, key);
  return key;
}
