'use client';

import { Sparkles } from 'lucide-react';
import type { ReactNode } from 'react';

// The gold close-day shell: ★ title + subtitle on the left, primary action on the
// right, optional footer row (e.g. the standalone card's error message).
export function CloseDayBanner({
  title,
  subtitle,
  action,
  footer,
}: {
  title: string;
  subtitle: string;
  action: ReactNode;
  footer?: ReactNode;
}) {
  return (
    // section, not article: this can nest inside PlanItemCard's <article> as the
    // logger footer, and a CTA banner isn't self-contained content anyway.
    <section className="rounded-lg border border-amber-500/40 bg-[#221b0a] shadow-lg shadow-black/50 p-3 flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="size-5 text-amber-300" aria-hidden />
          <div className="flex flex-col">
            <p className="text-sm font-semibold text-amber-100">{title}</p>
            <p className="text-xs text-amber-200/70">{subtitle}</p>
          </div>
        </div>
        {action}
      </div>
      {footer}
    </section>
  );
}
