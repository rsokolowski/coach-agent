'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Modal } from '@/ui/common/Modal';

// Thumbnails inside a user chat bubble + a Modal lightbox. Thumbnails and the
// full view both hit GET /api/photos/[id] (immutable-cached, so it's one fetch).
export function PhotoGrid({ photos }: { photos: { id: string }[] }) {
  const t = useTranslations('Chat');
  const [open, setOpen] = useState<number | null>(null);
  const [broken, setBroken] = useState<Record<string, boolean>>({});
  const touchStartX = useRef<number | null>(null);
  const multi = photos.length > 1;
  const goPrev = () => setOpen((o) => (o === null ? o : (o + photos.length - 1) % photos.length));
  const goNext = () => setOpen((o) => (o === null ? o : (o + 1) % photos.length));

  // Arrow-key nav while the lightbox is open. Escape is owned by Modal.
  useEffect(() => {
    if (open === null || !multi) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') goPrev();
      else if (e.key === 'ArrowRight') goNext();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // goPrev/goNext use functional setState, so they don't capture stale `open`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, multi]);

  if (photos.length === 0) return null;
  const current = open !== null ? photos[open] : undefined;
  const navBtn =
    'rounded border border-neutral-800 px-2 py-1 text-xs text-neutral-400 hover:text-neutral-200';
  const altFor = (i: number) =>
    photos.length > 1 ? `${t('photoAlt')} (${i + 1}/${photos.length})` : t('photoAlt');
  return (
    <>
      <div className={photos.length === 1 ? 'mb-1' : 'mb-1 grid grid-cols-2 gap-1'}>
        {photos.map((p, i) =>
          broken[p.id] ? (
            <div
              key={p.id}
              className="flex h-24 items-center justify-center rounded-lg bg-neutral-900 text-xs text-neutral-500"
            >
              {t('photoUnavailable')}
            </div>
          ) : (
            <button
              key={p.id}
              type="button"
              aria-label={altFor(i)}
              onClick={() => setOpen(i)}
              className="block"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={`/api/photos/${p.id}`}
                alt={altFor(i)}
                onError={() => setBroken((b) => ({ ...b, [p.id]: true }))}
                className={`rounded-lg object-cover ${photos.length === 1 ? 'max-h-60' : 'h-24 w-full'}`}
              />
            </button>
          ),
        )}
      </div>
      {current && open !== null && (
        <Modal
          ariaLabel={t('photoAlt')}
          onClose={() => setOpen(null)}
          headerTitle={`${open + 1} / ${photos.length}`}
          headerActions={
            multi ? (
              <>
                <button
                  type="button"
                  aria-label={t('photoPrev')}
                  onClick={goPrev}
                  className={navBtn}
                >
                  &lt;
                </button>
                <button
                  type="button"
                  aria-label={t('photoNext')}
                  onClick={goNext}
                  className={navBtn}
                >
                  &gt;
                </button>
              </>
            ) : undefined
          }
        >
          {broken[current.id] ? (
            <div className="flex h-60 items-center justify-center text-sm text-neutral-500">
              {t('photoUnavailable')}
            </div>
          ) : (
            <div
              onTouchStart={(e) => {
                touchStartX.current = e.touches[0]?.clientX ?? null;
              }}
              onTouchEnd={(e) => {
                const start = touchStartX.current;
                touchStartX.current = null;
                if (start === null || !multi) return;
                const end = e.changedTouches[0]?.clientX;
                if (end === undefined) return;
                const delta = end - start;
                if (Math.abs(delta) < 40) return;
                if (delta > 0) goPrev();
                else goNext();
              }}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={`/api/photos/${current.id}`}
                alt={altFor(open)}
                onError={() => setBroken((b) => ({ ...b, [current.id]: true }))}
                className="max-h-[70vh] w-full object-contain"
              />
            </div>
          )}
        </Modal>
      )}
    </>
  );
}
