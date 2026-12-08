'use client';

import { useId, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';

// One collapsed→expand highlight-frame thumbnail. Used inline in chat prose (resolved from a
// #frame:<photoId> markdown link) and in the FrameFallbackList. Built from phrasing-valid
// elements only (<span>/<button>/<img>) so it is safe to mount inside a markdown <p>/<li>.
// The <img> mounts only while expanded (collapsed costs nothing — nothing fetches). Frames
// are stored photos, served from /api/photos/<id>. The label is the coach's inline link text
// (untrusted model text, rendered only as text); the caption is the highlight description.
export function InlineFrameToggle({
  id,
  label,
  caption,
}: {
  id: string;
  label: ReactNode;
  caption?: string;
}) {
  const t = useTranslations('Clip');
  const [open, setOpen] = useState(false);
  // Stable id so the toggle button's aria-controls points at the expanded region (disclosure
  // pattern). useId is SSR-safe and unique per instance.
  const panelId = useId();
  return (
    <span className="inline-block align-baseline">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-baseline gap-1 text-left text-sky-300 hover:underline decoration-neutral-600"
      >
        <span aria-hidden>🖼</span>
        <span>{label}</span>
      </button>
      {open && (
        <span id={panelId} className="mt-1 block">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={`/api/photos/${id}`}
            alt={t('frameAlt')}
            className="max-h-80 w-auto rounded"
          />
          {caption ? (
            <span className="mt-0.5 block text-xs text-neutral-500">{caption}</span>
          ) : null}
        </span>
      )}
    </span>
  );
}
