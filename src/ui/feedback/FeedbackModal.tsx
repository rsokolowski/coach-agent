'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Modal } from '@/ui/common/Modal';
import { Portal } from '@/ui/common/Portal';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';

// Server rejects bodies over 5 MB; an oversized capture must not block the text.
const MAX_SCREENSHOT_BYTES = 4_500_000;

// Controlled by an imperative token: the parent (AccountMenu) bumps `openToken`
// to request the form. The send lifecycle (close → capture → POST → thanks, and
// reopen-on-error) stays fully internal so the parent only ever says "open now".
export function FeedbackModal({ openToken }: { openToken: number }) {
  const t = useTranslations('Feedback');
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [phase, setPhase] = useState<'idle' | 'sending' | 'sent' | 'error'>('idle');
  const [prevToken, setPrevToken] = useState(openToken);
  const thanksTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => () => clearTimeout(thanksTimer.current), []);

  // Open on token change — a render-phase adjustment (not an effect) so state is
  // never set synchronously inside an effect. The token is always consumed; a
  // bump mid-send is dropped rather than reopening over an in-flight capture.
  if (openToken !== prevToken) {
    setPrevToken(openToken);
    if (openToken !== 0 && phase !== 'sending') {
      setPhase('idle'); // drop any stale 'error'/'sent' from a previous attempt
      setOpen(true);
    }
  }

  async function submit() {
    const message = text.trim();
    if (!message || phase === 'sending') return;
    clearTimeout(thanksTimer.current); // a pending thanks timer must not flip phase during this send
    setPhase('sending');
    setOpen(false); // instant UX; the dialog is excluded from the capture via the filter below

    let screenshot: Blob | null = null;
    try {
      const { domToBlob } = await import('modern-screenshot');
      screenshot = await domToBlob(document.body, {
        type: 'image/png',
        // Exclude any open dialog (ours included) from the capture deterministically,
        // instead of relying on unmount-before-capture timing.
        filter: (node) => !(node instanceof Element && node.getAttribute('role') === 'dialog'),
      });
      if (screenshot.size > MAX_SCREENSHOT_BYTES) screenshot = null; // too large to send; submit text-only
    } catch {
      // non-fatal: feedback still submits without the image
    }

    const fd = new FormData();
    fd.append('text', message);
    fd.append('url', window.location.pathname + window.location.search);
    fd.append('viewport', `${window.innerWidth}x${window.innerHeight}`);
    if (screenshot) fd.append('screenshot', screenshot, 'screenshot.png');

    try {
      const res = await fetch('/api/feedback', { method: 'POST', body: fd });
      if (!res.ok) throw new Error(String(res.status));
      setText('');
      setPhase('sent');
      thanksTimer.current = setTimeout(() => setPhase('idle'), 3000);
    } catch {
      setPhase('error');
      setOpen(true); // reopen with the text preserved so the user can retry
    }
  }

  return (
    <Portal>
      {phase === 'sent' && (
        <div
          role="status"
          className="fixed bottom-20 right-4 z-50 rounded border border-neutral-700 bg-neutral-900 px-3 py-2 text-xs text-neutral-200"
        >
          {t('thanks')}
        </div>
      )}
      {open && (
        <Modal ariaLabel={t('title')} headerTitle={t('title')} onClose={() => setOpen(false)}>
          {phase === 'error' && (
            <p role="alert" className="text-xs text-red-400">
              {t('error')}
            </p>
          )}
          <Textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={t('placeholder')}
            rows={4}
          />
          <Button onClick={submit} disabled={!text.trim()}>
            {t('send')}
          </Button>
        </Modal>
      )}
    </Portal>
  );
}
