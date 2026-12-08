'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';

// The user's uploaded exercise clip, rendered inside their chat bubble. Streams from
// GET /api/clips/<id>; preload="metadata" so only the first frame/duration is fetched until
// the user presses play. A missing/unreadable file renders a text placeholder, never a broken
// <video> element. Height-capped so a portrait clip doesn't dominate the thread.
export function ClipBubble({ clipId }: { clipId: string; mime?: string }) {
  const t = useTranslations('Clip');
  const [broken, setBroken] = useState(false);
  if (broken) {
    return (
      <div className="mb-1 flex h-24 items-center justify-center rounded-lg bg-neutral-900 text-xs text-neutral-500">
        {t('clipUnavailable')}
      </div>
    );
  }
  return (
    <video
      controls
      preload="metadata"
      src={`/api/clips/${clipId}`}
      onError={() => setBroken(true)}
      className="mb-1 max-h-72 w-auto rounded-lg"
    />
  );
}
