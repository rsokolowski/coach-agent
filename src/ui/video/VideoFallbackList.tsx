'use client';

import { useTranslations } from 'next-intl';
import type { InlineVideoRef } from '@/server/agent/types';
import { ExerciseVideoToggle } from '@/ui/video/ExerciseVideoToggle';

// Technique videos the trainer fetched but did NOT anchor inline in its prose (a
// #video:<slug> link). Surfaced as a compact labeled group under the message so a fetched
// video is never lost. Collapsed by default, like the inline toggles. Renders nothing empty.
export function VideoFallbackList({ videos }: { videos: InlineVideoRef[] }) {
  const t = useTranslations('Video');
  if (videos.length === 0) return null;
  return (
    <div className="flex w-full flex-col gap-1.5">
      <p className="text-[10px] uppercase tracking-wider text-neutral-500">{t('fallbackHeading')}</p>
      {videos.map((v) => (
        <ExerciseVideoToggle
          key={v.slug}
          videoId={v.videoId}
          startSec={v.startSec}
          label={v.namePl}
          title={v.title}
          author={v.author}
        />
      ))}
    </div>
  );
}
