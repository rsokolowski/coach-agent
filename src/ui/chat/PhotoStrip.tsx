'use client';

import { useTranslations } from 'next-intl';
import type { Attachment } from './usePhotoAttachments';

export function PhotoStrip({
  attachments,
  onRemove,
  onRetry,
}: {
  attachments: Attachment[];
  onRemove: (localId: string) => void;
  onRetry: (localId: string) => void;
}) {
  const t = useTranslations('Chat');
  if (attachments.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2">
      {attachments.map((a) => (
        <div key={a.localId} className="relative size-16 overflow-hidden rounded-lg border border-neutral-700">
          {/* Local object-URL preview, not the API (the file may still be uploading). */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={a.previewUrl}
            alt={t('photoAlt')}
            className={`size-full object-cover ${a.status !== 'ready' ? 'opacity-50' : ''}`}
          />
          {a.status === 'uploading' && (
            <div className="absolute inset-0 flex items-center justify-center" role="status" aria-label={t('photoUploading')}>
              <div className="size-5 animate-spin rounded-full border-2 border-neutral-300 border-t-transparent" />
            </div>
          )}
          {a.status === 'error' && (
            <button
              type="button"
              onClick={() => onRetry(a.localId)}
              className="absolute inset-0 flex items-center justify-center bg-red-950/70 text-[10px] text-red-200"
            >
              {t('photoRetry')}
            </button>
          )}
          <button
            type="button"
            onClick={() => onRemove(a.localId)}
            aria-label={t('photoRemove')}
            className="absolute right-0.5 top-0.5 rounded-full bg-black/70 p-1.5 -m-0.5 text-xs leading-none text-neutral-200"
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
