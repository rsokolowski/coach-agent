'use client';

import { useEffect, useRef, useState } from 'react';
import { processImageFile } from './photoProcess';

export const MAX_PHOTOS = 4;

export type Attachment = {
  localId: string;
  previewUrl: string;
  status: 'uploading' | 'ready' | 'error';
  photoId?: string;
  blob: Blob;
  width: number;
  height: number;
};

export type AttachmentError = 'too_many' | 'process_failed';

// Owns the composer's photo attachments: process on add, upload immediately,
// expose ready photo ids for send. Errors surface via onError.
export function usePhotoAttachments(onError: (e: AttachmentError) => void) {
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const seq = useRef(0);
  const count = useRef(0);
  // Bumped by clear() so an in-flight addFiles batch can't keep appending into
  // a cleared/sent composer (which would desync count and leak photos forward).
  const gen = useRef(0);
  // Guards retry() against double-fire before the optimistic re-render lands.
  const uploadingRef = useRef(new Set<string>());

  // Revoke any outstanding preview URLs when the owner unmounts. The composer is
  // long-lived and relies on clear() on send, but StructuredForm unmounts on every
  // submit and never calls clear() — without this, each submitted photo form would
  // leak its previews. A ref (synced in an effect, not during render) mirrors the
  // latest attachments so the unmount cleanup isn't a stale, mount-time closure.
  // revokeObjectURL on an already-revoked URL is a no-op, so this is safe alongside
  // remove()/clear().
  const attachmentsRef = useRef(attachments);
  useEffect(() => {
    attachmentsRef.current = attachments;
  });
  useEffect(
    () => () => {
      for (const a of attachmentsRef.current) URL.revokeObjectURL(a.previewUrl);
    },
    [],
  );

  async function uploadOne(localId: string, blob: Blob, width: number, height: number) {
    const fd = new FormData();
    fd.append('file', blob, 'photo.jpg');
    fd.append('width', String(width));
    fd.append('height', String(height));
    let photoId: string | null = null;
    try {
      const resp = await fetch('/api/photos', { method: 'POST', body: fd });
      if (resp.ok) photoId = ((await resp.json()) as { id: string }).id;
    } catch {
      // network failure -> error state below
    }
    uploadingRef.current.delete(localId);
    setAttachments((prev) =>
      prev.map((a) =>
        a.localId !== localId ? a : photoId ? { ...a, status: 'ready', photoId } : { ...a, status: 'error' },
      ),
    );
  }

  async function addFiles(fileList: Iterable<File>) {
    const myGen = gen.current;
    for (const file of Array.from(fileList)) {
      if (count.current >= MAX_PHOTOS) {
        onError('too_many');
        return;
      }
      // Pre-increment so the limit guard sees in-flight files; rolled back if the
      // process fails or the batch is superseded by a clear() after the await.
      count.current += 1;
      let processed;
      try {
        processed = await processImageFile(file);
      } catch {
        // clear() already zeroed count for a superseded batch; only roll back
        // our own pre-increment when we're still the current generation.
        if (gen.current !== myGen) return;
        count.current -= 1;
        onError('process_failed');
        continue;
      }
      if (gen.current !== myGen) return;
      const localId = `att-${seq.current++}`;
      uploadingRef.current.add(localId);
      // Compute the object URL outside the updater: React StrictMode runs the
      // updater twice in dev, which would mint (and leak) a second blob URL.
      const previewUrl = URL.createObjectURL(processed.blob);
      setAttachments((prev) => [
        ...prev,
        {
          localId,
          previewUrl,
          status: 'uploading',
          blob: processed.blob,
          width: processed.width,
          height: processed.height,
        },
      ]);
      void uploadOne(localId, processed.blob, processed.width, processed.height);
    }
  }

  function remove(localId: string) {
    const att = attachments.find((a) => a.localId === localId);
    if (!att) return;
    count.current -= 1;
    URL.revokeObjectURL(att.previewUrl);
    if (att.photoId) void fetch(`/api/photos/${att.photoId}`, { method: 'DELETE' });
    setAttachments((prev) => prev.filter((a) => a.localId !== localId));
  }

  function retry(localId: string) {
    const att = attachments.find((a) => a.localId === localId);
    if (!att || att.status !== 'error') return;
    if (uploadingRef.current.has(localId)) return;
    uploadingRef.current.add(localId);
    setAttachments((prev) =>
      prev.map((a) => (a.localId === localId && a.status === 'error' ? { ...a, status: 'uploading' } : a)),
    );
    void uploadOne(localId, att.blob, att.width, att.height);
  }

  function clear() {
    gen.current += 1;
    for (const a of attachments) URL.revokeObjectURL(a.previewUrl);
    count.current = 0;
    setAttachments([]);
  }

  return {
    attachments,
    addFiles,
    remove,
    retry,
    clear,
    uploading: attachments.some((a) => a.status === 'uploading'),
    readyPhotoIds: attachments.flatMap((a) => (a.status === 'ready' && a.photoId ? [a.photoId] : [])),
  };
}
