'use client';

import { useEffect, useState, type RefObject } from 'react';
import { useTranslations } from 'next-intl';
import { Film, Paperclip, Send } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { PhotoSourceMenu } from './PhotoSourceMenu';
import { PhotoStrip } from './PhotoStrip';
import { usePhotoAttachments, type AttachmentError } from './usePhotoAttachments';
import { useClipAttachment, type ClipError } from './useClipAttachment';

// Shared chat composer (ChatPanel + ExerciseChatSheet): text input + photo
// attachments via picker, clipboard paste, and drag-drop, plus a single video clip.
// Photos and a clip are mutually exclusive per message (a clip takes the whole slot).
export function ChatComposer({
  draft,
  onDraftChange,
  busy,
  onSend,
  inputRef,
  placeholder,
}: {
  draft: string;
  onDraftChange: (v: string) => void;
  busy: boolean;
  onSend: (message: string, photoIds: string[], clipId?: string) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  // Context-specific input placeholder (defaults to the generic t('placeholder')). While busy,
  // the "trainer is responding" placeholder always wins so the locked input reads as intentional.
  placeholder?: string;
}) {
  const t = useTranslations('Chat');
  const [error, setError] = useState<AttachmentError | null>(null);
  const [clipErr, setClipErr] = useState<ClipError['code'] | null>(null);
  const att = usePhotoAttachments(setError);
  const clipAtt = useClipAttachment((e) => setClipErr(e.code));

  const onAddFiles = (files: File[]) => {
    setError(null);
    setClipErr(null);
    // Mutual exclusion: choosing photos drops any pending/uploaded clip.
    clipAtt.clear();
    void att.addFiles(files);
  };

  const onAddClip = (file: File) => {
    setError(null);
    setClipErr(null);
    // Mutual exclusion: a clip takes the whole attachment slot — drop any photos.
    att.clear();
    void clipAtt.addFile(file);
  };

  // Drag-drop and clipboard paste can carry a video; route it to the clip slot instead of
  // the photo path (which would reject it as "not a photo"). A clip and photos are mutually
  // exclusive, so a video in the batch claims the whole slot. Match by extension as well as
  // MIME: OS file drags (esp. Windows Explorer) often report an empty file.type, which would
  // otherwise misroute the video into the photo path. The server still byte-sniffs on upload.
  const isVideoFile = (f: File) =>
    f.type.startsWith('video/') || /\.(mp4|m4v|mov|webm|avi|mkv|3gp)$/i.test(f.name);
  const onAddDropped = (files: File[]) => {
    const video = files.find(isVideoFile);
    if (video) onAddClip(video);
    else if (files.length > 0) onAddFiles(files);
  };

  const canSend =
    !busy &&
    !att.uploading &&
    !clipAtt.uploading &&
    (draft.trim().length > 0 || att.readyPhotoIds.length > 0 || clipAtt.readyClipId !== null);

  // A file drop that misses the composer's drop zone would otherwise navigate the
  // tab to the image and lose the chat state. Swallow window-level file drag/drop
  // only — dragging text within the page must keep its default behavior.
  useEffect(() => {
    const prevent = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
    };
    window.addEventListener('dragover', prevent);
    window.addEventListener('drop', prevent);
    return () => {
      window.removeEventListener('dragover', prevent);
      window.removeEventListener('drop', prevent);
    };
  }, []);

  const clipErrText =
    clipErr === 'clipTooLong'
      ? t('clipTooLong')
      : clipErr === 'clipTooLarge'
        ? t('clipTooLarge')
        : t('clipUploadFailed');

  return (
    <div
      className="flex flex-col gap-2 border-t border-neutral-800 pt-2"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        onAddDropped(Array.from(e.dataTransfer.files));
      }}
    >
      {error && (
        <p role="alert" className="text-xs text-red-400">
          {error === 'too_many' ? t('photoTooMany') : t('photoProcessFailed')}
        </p>
      )}
      {clipErr && (
        <p role="alert" className="text-xs text-red-400">
          {clipErrText}
        </p>
      )}
      <PhotoStrip
        attachments={att.attachments}
        onRemove={(id) => {
          setError(null);
          att.remove(id);
        }}
        onRetry={att.retry}
      />
      {clipAtt.clip && (
        <div className="flex flex-wrap gap-2">
          <div className="relative size-16 overflow-hidden rounded-lg border border-neutral-700 bg-neutral-800">
            {/* Thumbnail = the clip's own first frame (#t=0.1 nudges browsers to paint a frame,
                not a black poster). Muted/playsInline so it never autoplays audio. */}
            <video
              src={`${clipAtt.clip.previewUrl}#t=0.1`}
              muted
              playsInline
              preload="metadata"
              aria-label={t('clipLabel')}
              className={`size-full object-cover ${clipAtt.clip.status !== 'ready' ? 'opacity-50' : ''}`}
            />
            {/* Corner badge so it reads unmistakably as a video, not a photo. */}
            <span className="pointer-events-none absolute bottom-0.5 left-0.5 rounded bg-black/70 p-0.5">
              <Film className="size-3 text-neutral-200" aria-hidden />
            </span>
            {clipAtt.clip.status === 'uploading' && (
              <div
                className="absolute inset-0 flex items-center justify-center"
                role="status"
                aria-label={t('clipUploading')}
              >
                <div className="size-5 animate-spin rounded-full border-2 border-neutral-300 border-t-transparent" />
              </div>
            )}
            <button
              type="button"
              onClick={() => {
                setClipErr(null);
                clipAtt.remove();
              }}
              aria-label={t('clipRemove')}
              className="absolute right-0.5 top-0.5 rounded-full bg-black/70 p-1.5 -m-0.5 text-xs leading-none text-neutral-200"
            >
              ×
            </button>
          </div>
        </div>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!canSend) return;
          const ids = att.readyPhotoIds;
          const clipId = clipAtt.readyClipId ?? undefined;
          att.clear();
          clipAtt.clear();
          setError(null);
          setClipErr(null);
          onSend(draft, ids, clipId);
        }}
        className="flex gap-2"
      >
        {/* One unified attach control: paperclip → menu (take photo / gallery / video). The
            video file input lives inside PhotoSourceMenu (accept="video/*"). */}
        <PhotoSourceMenu
          onAddFiles={onAddFiles}
          onAddClip={onAddClip}
          disabled={busy}
          triggerAriaLabel={t('attach')}
          triggerButton={
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-10 rounded-full text-neutral-400 hover:text-neutral-200"
            />
          }
        >
          <Paperclip className="size-5" aria-hidden />
        </PhotoSourceMenu>
        <Input
          ref={inputRef}
          value={draft}
          onChange={(e) => onDraftChange(e.target.value)}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData.files);
            if (files.length > 0) {
              e.preventDefault();
              onAddDropped(files);
            }
          }}
          placeholder={busy ? t('placeholderBusy') : (placeholder ?? t('placeholder'))}
          disabled={busy}
          className={`flex-1 h-10 rounded-full px-4 ${busy ? 'animate-pulse placeholder:italic' : ''}`}
        />
        <Button
          type="submit"
          size="icon"
          disabled={!canSend}
          aria-label={t('send')}
          className="size-10 rounded-full bg-sky-600 text-white hover:bg-sky-500"
        >
          {busy ? (
            <span
              className="inline-block size-5 animate-spin rounded-full border-2 border-white/60 border-t-transparent motion-reduce:animate-none"
              aria-hidden
            />
          ) : (
            <Send className="size-5" aria-hidden />
          )}
        </Button>
      </form>
    </div>
  );
}
