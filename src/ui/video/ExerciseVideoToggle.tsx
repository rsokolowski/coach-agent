'use client';

import { useId, useState, type ReactNode } from 'react';
import { Play } from 'lucide-react';
import { useTranslations } from 'next-intl';

// One shared collapsed→expand technique-video player. Used inline in chat prose (resolved
// from a #video:<slug> markdown link), in the /today logger, and the /plan drawer. Built
// from phrasing-valid elements only (<span>/<button>/<a>/<iframe>) so it is safe to mount
// inside a markdown <p>/<li>. The iframe mounts only while expanded (collapsed costs nothing,
// nothing preloads or plays); no autoplay — the user presses play. The src is built from the
// server-derived videoId/startSec, never from model text. title/author are untrusted metadata,
// rendered as plain text.
export function ExerciseVideoToggle({
  videoId,
  startSec,
  label,
  meta,
  title,
  author,
  name,
  defaultOpen = false,
}: {
  videoId: string;
  startSec: number;
  label: ReactNode;
  meta?: ReactNode;
  title?: string;
  author?: string;
  // Accessible name for the embedded player (the iframe `title`). Chat and the /today logger
  // pass the resolved exercise name because their `label` is a ReactNode, not a string; when
  // omitted we fall back to a string label, else a generic placeholder.
  name?: string;
  // Initial expanded state (the landing pre-opens one player so an actual video is
  // visible); the disclosure still toggles normally afterwards.
  defaultOpen?: boolean;
}) {
  const t = useTranslations('Video');
  const [open, setOpen] = useState(defaultOpen);
  // Stable id so the toggle button's aria-controls points at the expanded region (disclosure
  // pattern). useId is SSR-safe and unique per instance.
  const panelId = useId();
  const secondary = [title, author].filter(Boolean).join(' · ');
  const playerTitle = name ?? (typeof label === 'string' ? label : 'video');
  return (
    <span className="flex flex-col gap-1.5">
      <span className="flex items-baseline justify-between gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-controls={panelId}
          className="inline-flex items-baseline gap-1 text-left text-sky-300 hover:underline decoration-neutral-600"
        >
          <Play className="size-3 self-center shrink-0" aria-hidden />
          <span>{label}</span>
        </button>
        {meta != null && <span className="text-xs text-neutral-400 text-right">{meta}</span>}
      </span>
      {open && (
        <span id={panelId} className="flex flex-col gap-1.5">
          <span className="block aspect-video w-full max-w-xl overflow-hidden rounded-lg bg-black">
            <iframe
              className="h-full w-full"
              src={`https://www.youtube-nocookie.com/embed/${videoId}?start=${startSec}`}
              title={playerTitle}
              loading="lazy"
              allowFullScreen
              allow="accelerometer; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
              referrerPolicy="strict-origin-when-cross-origin"
            />
          </span>
          {secondary && <span className="block text-xs text-neutral-500">{secondary}</span>}
          <a
            href={`https://www.youtube.com/watch?v=${videoId}&t=${startSec}s`}
            target="_blank"
            rel="noopener noreferrer"
            className="self-start text-xs text-sky-400 hover:underline"
          >
            {t('openOnYouTube')}
          </a>
        </span>
      )}
    </span>
  );
}
