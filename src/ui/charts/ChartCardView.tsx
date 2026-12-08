import type { ReactNode } from 'react';

// The chart card chrome (border + header + fixed-height body), shared by the real
// /charts ChartCard and the landing's ChartScreen so the frame stays in sync — not
// just the line. The body (loading/empty/error states or the chart) is passed as
// children; the header `action` (e.g. the "ask AI" link) is optional and omitted on
// the landing.
export function ChartCardView({
  name,
  action,
  children,
}: {
  name: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="rounded-lg border border-neutral-800 bg-neutral-900/40 p-3 flex flex-col gap-2">
      <header className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{name}</h2>
        {action}
      </header>
      <div className="h-48 w-full">{children}</div>
    </section>
  );
}
