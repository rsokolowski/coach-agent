'use client';

import { useEffect, useReducer, useRef, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Info, MessageSquare, FileText, Bell, Download, LogOut, Trash2 } from 'lucide-react';
import { AboutMeModal } from '@/ui/account/AboutMeModal';
import { DeleteAccountModal } from '@/ui/account/DeleteAccountModal';
import { FeedbackModal } from '@/ui/feedback/FeedbackModal';
import { useIsClient } from '@/lib/useIsClient';
import { isMobile } from '@/lib/isMobile';
import {
  hasDeferredPrompt,
  isIosSafari,
  isStandalone,
  onInstallChange,
  promptInstall,
} from '@/ui/pwa/installPrompt';

type SessionUser = { name?: string | null; email?: string | null; image?: string | null };

const itemClass =
  'flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-neutral-200 hover:bg-neutral-800';

export function AccountMenu({
  user,
  logoutAction,
  deleteAccountAction,
}: {
  user: SessionUser;
  logoutAction: () => void | Promise<void>;
  deleteAccountAction: () => void | Promise<void>;
}) {
  const t = useTranslations('Account');
  const [open, setOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [feedbackToken, setFeedbackToken] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [open]);

  const initial = (user.name?.trim() || user.email?.trim() || '?').charAt(0).toUpperCase();

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-label={t('menuLabel')}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex size-9 items-center justify-center overflow-hidden rounded-full border border-neutral-700 bg-neutral-800 text-sm font-semibold text-neutral-200 hover:border-neutral-500"
      >
        {user.image ? (
          // eslint-disable-next-line @next/next/no-img-element -- remote Google avatar; avoids next/image remotePatterns config
          <img src={user.image} alt="" referrerPolicy="no-referrer" className="size-full object-cover" />
        ) : (
          <span aria-hidden>{initial}</span>
        )}
      </button>

      {open && (
        <div
          role="menu"
          aria-label={t('menuLabel')}
          className="absolute right-0 z-30 mt-2 w-48 overflow-hidden rounded-md border border-neutral-800 bg-neutral-900 py-1 shadow-xl"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              setAboutOpen(true);
            }}
            className={itemClass}
          >
            <Info className="size-4 text-neutral-400" aria-hidden /> {t('about')}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              setFeedbackToken((n) => n + 1);
            }}
            className={itemClass}
          >
            <MessageSquare className="size-4 text-neutral-400" aria-hidden /> {t('feedback')}
          </button>
          <Link
            href="/terms"
            role="menuitem"
            onClick={() => setOpen(false)}
            className={itemClass}
          >
            <FileText className="size-4 text-neutral-400" aria-hidden /> {t('terms')}
          </Link>
          <Link
            href="/notifications"
            role="menuitem"
            onClick={() => setOpen(false)}
            className={itemClass}
          >
            <Bell className="size-4 text-neutral-400" aria-hidden /> {t('notifications')}
          </Link>
          <InstallMenuItem />
          {/* No onClick teardown here: closing the menu would unmount the form and cancel
              the submit. The signOut redirect tears the page down instead. */}
          <form action={logoutAction}>
            <button type="submit" role="menuitem" className={itemClass}>
              <LogOut className="size-4 text-neutral-400" aria-hidden /> {t('logout')}
            </button>
          </form>
          <div className="my-1 border-t border-neutral-800" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              setDeleteOpen(true);
            }}
            className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-red-400 hover:bg-red-950/40"
          >
            <Trash2 className="size-4" aria-hidden /> {t('deleteAccount')}
          </button>
        </div>
      )}

      <AboutMeModal open={aboutOpen} onClose={() => setAboutOpen(false)} />
      <DeleteAccountModal
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        deleteAccountAction={deleteAccountAction}
      />
      <FeedbackModal openToken={feedbackToken} />
    </div>
  );
}

// Durable mobile-only "install" entry — the re-entry point after the one-time in-chat install
// card is dismissed. Symmetric with notifications living permanently in Settings. Capability
// gate mirrors the in-chat InstallCta: visible only on a mobile, non-standalone client that can
// either prompt natively (Android/Chromium, beforeinstallprompt captured) or follow the iOS
// Safari Share steps. Stays reactive to onInstallChange so it appears if the event fires after
// mount and disappears on appinstalled. useIsClient keeps SSR/first paint empty (no hydration
// mismatch from navigator/matchMedia reads).
function InstallMenuItem() {
  const t = useTranslations('Account');
  const tCta = useTranslations('Cta');
  const isClient = useIsClient();
  const [, forceUpdate] = useReducer((n: number) => n + 1, 0);
  useEffect(() => onInstallChange(forceUpdate), []);
  const [showIosHint, setShowIosHint] = useState(false);

  if (!isClient || !isMobile() || isStandalone()) return null;
  const canPrompt = hasDeferredPrompt();
  const ios = isIosSafari();
  // Mobile, not iOS Safari, event not captured yet: nothing actionable to offer.
  if (!canPrompt && !ios) return null;

  return (
    <>
      <button
        type="button"
        role="menuitem"
        onClick={() => {
          // Chromium: fire the native dialog (this click is the required user gesture).
          // iOS Safari: there's no programmatic install — reveal the manual Share steps inline.
          if (canPrompt) void promptInstall();
          else setShowIosHint(true);
        }}
        className={itemClass}
      >
        <Download className="size-4 text-neutral-400" aria-hidden /> {t('install')}
      </button>
      {ios && showIosHint && (
        <p className="px-3 pb-2 text-xs text-neutral-400">{tCta('installIos')}</p>
      )}
    </>
  );
}
