'use client';

import { useEffect, useRef, useState } from 'react';
import { MAX_CLIP_BYTES, MAX_CLIP_DURATION_SEC } from '@/server/clips/validate';

// Pure constants only from validate.ts (no Node imports) — safe in the browser.

export type ClipAttachment = {
  localId: string;
  previewUrl: string;
  status: 'uploading' | 'ready' | 'error';
  clipId?: string;
  durationSec: number;
};

// Discriminated by `code` so the composer can pick the right Polish toast. The pre-upload
// caps fire before any network call; uploadFailed covers network/HTTP failure.
export type ClipError = { code: 'clipTooLong' | 'clipTooLarge' | 'uploadFailed' };

// Read a clip's duration (and intrinsic dimensions) via a throwaway <video> + an object
// URL. No canvas, no transcode — this is advisory metadata; the server re-probes with
// ffprobe. Resolves on loadedmetadata; rejects on error so a corrupt file is caught.
function probeClip(file: File): Promise<{ durationSec: number; width: number; height: number; objectUrl: string }> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    const cleanup = () => {
      video.removeEventListener('loadedmetadata', onMeta);
      video.removeEventListener('error', onErr);
    };
    const onMeta = () => {
      cleanup();
      resolve({
        durationSec: video.duration,
        width: video.videoWidth,
        height: video.videoHeight,
        objectUrl,
      });
    };
    const onErr = () => {
      cleanup();
      URL.revokeObjectURL(objectUrl);
      reject(new Error('clip_metadata_failed'));
    };
    video.addEventListener('loadedmetadata', onMeta);
    video.addEventListener('error', onErr);
    video.src = objectUrl;
    video.load();
  });
}

// Owns the composer's single clip attachment (a clip occupies the whole attachment slot;
// see ChatComposer mutual exclusion). On pick: probe duration/size and reject over the
// caps BEFORE uploading, then POST the raw bytes to /api/clips. Mirrors usePhotoAttachments
// but for ONE clip. Errors surface via onError.
export function useClipAttachment(onError: (e: ClipError) => void) {
  const [clip, setClip] = useState<ClipAttachment | null>(null);
  const seq = useRef(0);
  // Bumped by clear()/remove() so an in-flight addFile can't resurrect a cleared slot.
  const gen = useRef(0);

  // Revoke the outstanding preview URL on unmount (StructuredForm-style owners may unmount
  // without calling clear()). A ref mirrors the latest clip so cleanup isn't a stale closure.
  const clipRef = useRef(clip);
  useEffect(() => {
    clipRef.current = clip;
  });
  useEffect(
    () => () => {
      if (clipRef.current) URL.revokeObjectURL(clipRef.current.previewUrl);
    },
    [],
  );

  async function upload(localId: string, file: File, durationSec: number, width: number, height: number) {
    const fd = new FormData();
    fd.append('file', file, file.name);
    fd.append('duration', String(durationSec));
    fd.append('width', String(width));
    fd.append('height', String(height));
    let clipId: string | null = null;
    try {
      const resp = await fetch('/api/clips', { method: 'POST', body: fd });
      if (resp.ok) clipId = ((await resp.json()) as { id: string }).id;
    } catch {
      // network failure -> error state below
    }
    setClip((prev) =>
      !prev || prev.localId !== localId
        ? prev
        : clipId
          ? { ...prev, status: 'ready', clipId }
          : { ...prev, status: 'error' },
    );
    if (!clipId) onError({ code: 'uploadFailed' });
  }

  async function addFile(file: File) {
    const myGen = gen.current;
    // Size is known synchronously — reject before even probing.
    if (file.size > MAX_CLIP_BYTES) {
      onError({ code: 'clipTooLarge' });
      return;
    }
    let probed;
    try {
      probed = await probeClip(file);
    } catch {
      if (gen.current !== myGen) return;
      onError({ code: 'uploadFailed' });
      return;
    }
    if (gen.current !== myGen) {
      URL.revokeObjectURL(probed.objectUrl);
      return;
    }
    if (probed.durationSec > MAX_CLIP_DURATION_SEC) {
      URL.revokeObjectURL(probed.objectUrl);
      onError({ code: 'clipTooLong' });
      return;
    }
    // Replace any prior slot (a clip is single-attachment; picking a new one supersedes).
    setClip((prev) => {
      if (prev) URL.revokeObjectURL(prev.previewUrl);
      return null;
    });
    const localId = `clip-${seq.current++}`;
    setClip({
      localId,
      previewUrl: probed.objectUrl,
      status: 'uploading',
      durationSec: probed.durationSec,
    });
    void upload(localId, file, probed.durationSec, probed.width, probed.height);
  }

  function remove() {
    gen.current += 1;
    setClip((prev) => {
      if (!prev) return null;
      URL.revokeObjectURL(prev.previewUrl);
      if (prev.clipId) void fetch(`/api/clips/${prev.clipId}`, { method: 'DELETE' });
      return null;
    });
  }

  function clear() {
    gen.current += 1;
    setClip((prev) => {
      if (prev) URL.revokeObjectURL(prev.previewUrl);
      return null;
    });
  }

  return {
    clip,
    addFile,
    remove,
    clear,
    uploading: clip?.status === 'uploading',
    readyClipId: clip?.status === 'ready' && clip.clipId ? clip.clipId : null,
  };
}
