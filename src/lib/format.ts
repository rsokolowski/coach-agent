// User-facing formatting. The agent context (src/server/agent/context.ts) has
// its own server-only time helpers but shares this constant — single source so
// agent timestamps and UI timestamps can't drift. Hardcoded until
// user_profile.timezone exists (P2+ note in CLAUDE.md).
export const USER_TZ = 'Europe/Warsaw';

export function formatDuration(totalSec: number): string {
  if (totalSec < 90) return `${totalSec} s`;
  if (totalSec >= 3600) {
    const totalMin = Math.round(totalSec / 60);
    const h = Math.floor(totalMin / 60);
    const min = totalMin % 60;
    return min > 0 ? `${h} h ${min} min` : `${h} h`;
  }
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return sec > 0 ? `${min} min ${sec} s` : `${min} min`;
}

// Approximate minute-granularity time budget ("~45 min", "~1 h 15 min") for
// plan-level durations. Not formatDuration directly: that renders totals under
// 90 s in seconds, which is wrong for a budget expressed in minutes.
export function formatApproxMinutes(totalMin: number): string {
  const min = Math.round(totalMin);
  return `~${min < 2 ? `${min} min` : formatDuration(min * 60)}`;
}

const kmFmt = new Intl.NumberFormat('pl-PL', { maximumFractionDigits: 1 });

export function formatDistance(meters: number): string {
  if (meters < 1000) return `${meters} m`;
  return `${kmFmt.format(meters / 1000)} km`;
}

export function formatPace(secPerKm: number): string {
  // Round to whole seconds first, then split — otherwise 299.6 → min 4, sec 60.
  const total = Math.round(secPerKm);
  const min = Math.floor(total / 60);
  const sec = total % 60;
  return `${min}:${String(sec).padStart(2, '0')} /km`;
}

const dateTimeFmt = new Intl.DateTimeFormat('sv-SE', {
  timeZone: USER_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

export function formatUserDateTime(d: Date): string {
  // sv-SE gives ISO-like "YYYY-MM-DD HH:MM"
  return dateTimeFmt.format(d);
}

export function formatUserDate(d: Date): string {
  return formatUserDateTime(d).slice(0, 10);
}

// Today's calendar date (YYYY-MM-DD) in the user's timezone. Shared so callers
// stop hand-rolling their own Intl formatter.
export function todayLocalIso(): string {
  return formatUserDate(new Date());
}

// Whole days from `fromIso` to `toIso` (both 'YYYY-MM-DD'), computed at UTC midnight so it's
// timezone-agnostic. Positive when `toIso` is later. Used by the /today "Nadchodzące" banner.
export function daysBetweenIso(fromIso: string, toIso: string): number {
  const from = new Date(`${fromIso}T00:00:00Z`).getTime();
  const to = new Date(`${toIso}T00:00:00Z`).getTime();
  return Math.round((to - from) / 86_400_000);
}

// Short "DD.MM" label from a YYYY-MM-DD calendar date (e.g. "2026-06-25" → "25.06").
// String math, not Intl: the input is already a local calendar date, so there's no TZ to
// apply — running it through a Date would risk an off-by-one near midnight (see lib/ymd).
export function formatDayMonth(ymd: string): string {
  const [, m, d] = ymd.split('-');
  return `${d}.${m}`;
}

export function formatUsd(n: number): string {
  return `$${n.toFixed(4)}`;
}
