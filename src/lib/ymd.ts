// Pure YYYY-MM-DD date helpers. Work via UTC math + string formatting to
// sidestep JS Date's local-timezone pitfalls. No React, no Drizzle, no I/O.

export function parseYmd(ymd: string): { y: number; m: number; d: number } {
  const [y, m, d] = ymd.split('-').map((s) => parseInt(s, 10));
  return { y: y!, m: m!, d: d! };
}

export function ymdToUtcDate(ymd: string): Date {
  const { y, m, d } = parseYmd(ymd);
  return new Date(Date.UTC(y, m - 1, d));
}

export function formatYmd(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

export function addDays(ymd: string, n: number): string {
  const dt = ymdToUtcDate(ymd);
  dt.setUTCDate(dt.getUTCDate() + n);
  return formatYmd(dt);
}

// Returns the Monday of the ISO week containing `ymd`, in YYYY-MM-DD.
// Sunday is treated as the end of the week (day 7), not the start.
export function mondayOf(ymd: string): string {
  const dt = ymdToUtcDate(ymd);
  const wd = dt.getUTCDay() === 0 ? 7 : dt.getUTCDay(); // 1..7, Mon=1
  dt.setUTCDate(dt.getUTCDate() - (wd - 1));
  return formatYmd(dt);
}
