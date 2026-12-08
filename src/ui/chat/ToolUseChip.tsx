'use client';

import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';

// Raw tool names are developer-facing; users see a Polish progress label. The chip carries no
// per-call status — it's a calm liveness marker. `running` spins the gear on the newest chip.
export function ToolUseChip({ name, running }: { name: string; running?: boolean }) {
  const tLabels = useTranslations('Chat.toolLabels');
  const tDesc = useTranslations('Chat.toolDescriptions');
  const label = tLabels.has(name) ? tLabels(name) : tLabels('fallback');
  // Hover reveals a plain-Polish description of what the coach is doing — never the
  // raw tool name, which is developer-facing.
  const description = tDesc.has(name) ? tDesc(name) : tDesc('fallback');
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full bg-neutral-800 px-2 py-0.5 text-xs text-neutral-300 mr-1.5 mb-1"
      title={description}
    >
      <span className={cn('opacity-60', running && 'inline-block animate-spin motion-reduce:animate-none')}>⚙</span>
      <span>{label}</span>
    </span>
  );
}
