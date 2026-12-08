'use client';

import { useTranslations } from 'next-intl';
import type { InlineFrameRef } from '@/server/agent/types';
import { InlineFrameToggle } from './InlineFrameToggle';

// Highlight frames the coach's analysis produced but did NOT anchor inline in its prose (a
// #frame:<id> link). Surfaced as a compact labeled group under the message so an extracted
// frame is never lost. Collapsed by default, like the inline toggles. Renders nothing empty.
// FrameFallbackList has only a caption per frame (no separate short label), so the caption is
// reused as both the toggle label and the expanded description.
export function FrameFallbackList({ frames }: { frames: InlineFrameRef[] }) {
  const t = useTranslations('Clip');
  if (frames.length === 0) return null;
  return (
    <div className="flex w-full flex-col gap-1.5">
      <p className="text-[10px] uppercase tracking-wider text-neutral-500">{t('framesHeading')}</p>
      {frames.map((f) => (
        <InlineFrameToggle
          key={f.id}
          id={f.id}
          label={f.caption || t('frameLabelFallback')}
          caption={f.caption}
        />
      ))}
    </div>
  );
}
