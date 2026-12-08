'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ChatThread } from '@/ui/chat/ChatThread';
import { ChatComposer } from '@/ui/chat/ChatComposer';
import { useChatStream } from '@/ui/chat/useChatStream';
import { useStickToBottom, lastMessageSignal } from '@/ui/chat/useStickToBottom';

// Bottom-sheet mini-chat about one exercise (Mock A). An overlay, never navigation —
// the /today page (and SessionLogger state) stays mounted underneath. Messages go
// through the same /api/chat route and land in the shared chat history.
export function ExerciseChatSheet({
  planItemId,
  exerciseName,
  onClose,
}: {
  planItemId: string;
  exerciseName: string;
  onClose: () => void;
}) {
  const t = useTranslations('Today');
  const { items, busy, send, submitForm } = useChatStream([], {
    exerciseContext: { planItemId, exerciseName },
  });
  const [draft, setDraft] = useState('');
  const [open, setOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Flip after mount (next frame) so the translate-y transition animates the sheet in.
  useEffect(() => {
    const id = requestAnimationFrame(() => setOpen(true));
    return () => cancelAnimationFrame(id);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    inputRef.current?.focus();
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
    };
  }, [onClose]);

  // Pin to the bottom on each new message and re-pin through async media loads, but align the
  // reply's top when it lands (same fix as the main chat surface — see useStickToBottom).
  useStickToBottom(scrollRef, contentRef, items, lastMessageSignal(items));

  return (
    <>
      {/* Stacking: backdrop z-30 and sheet z-40 sit above BottomNav and below Modal (z-50). */}
      <div className="fixed inset-0 z-30 bg-black/50" onClick={onClose} aria-hidden />
      <section
        role="dialog"
        aria-modal="true"
        aria-label={t('exerciseChatTitle')}
        className={`fixed inset-x-0 bottom-0 z-40 mx-auto flex h-[78dvh] max-w-2xl flex-col rounded-t-2xl border-x border-t border-neutral-700 bg-neutral-950 transition-transform duration-300 ${open ? 'translate-y-0' : 'translate-y-full'}`}
      >
        <header className="relative flex items-center justify-between gap-2 border-b border-neutral-800 px-4 pt-4 pb-2">
          <div className="absolute left-1/2 top-1.5 h-1 w-10 -translate-x-1/2 rounded-full bg-neutral-700" />
          <div className="min-w-0">
            <p className="text-[10px] uppercase tracking-wider text-sky-300">
              {t('exerciseChatTitle')}
            </p>
            <p className="truncate text-sm font-medium">{exerciseName}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded border border-neutral-800 px-2 py-1 text-xs text-neutral-400 hover:text-neutral-200"
          >
            {t('closeChat')}
          </button>
        </header>
        <div ref={scrollRef} className="flex flex-1 flex-col overflow-y-auto px-4 py-3">
          <div ref={contentRef} className="flex flex-1 flex-col gap-3">
            {/* notifyMuted is intentionally not threaded here: this overlay starts empty and never
                reloads, so the durability concern that motivates it on /chat doesn't apply, and a
                notify CTA can only surface on the rare full comeback-reconcile turn. Not worth a
                5-level prop drill + an extra page-load query. */}
            <ChatThread items={items} busy={busy} onSubmitForm={submitForm} />
          </div>
        </div>
        <div className="px-4 pb-3">
          <ChatComposer
            draft={draft}
            onDraftChange={setDraft}
            busy={busy}
            onSend={(message, photoIds, clipId) => {
              setDraft('');
              send(message, undefined, photoIds, clipId);
            }}
            inputRef={inputRef}
          />
        </div>
      </section>
    </>
  );
}
