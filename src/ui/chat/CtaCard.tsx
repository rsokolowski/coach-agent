'use client';

import { useEffect, useReducer, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useIsClient } from '@/lib/useIsClient';
import { isMobile } from '@/lib/isMobile';
import { enablePush, needsIosInstall, pushSupported } from '@/ui/notifications/enablePush';
import {
  hasDeferredPrompt,
  isIosSafari,
  isStandalone,
  onInstallChange,
  promptInstall,
  readInstallDismissed,
  rememberInstallDismissed,
} from '@/ui/pwa/installPrompt';

// Defined locally (not imported from src/server) to keep the client/server boundary.
// Must stay in sync with ChatMessageMetadata.cta in src/server/agent/types.ts.
export type CtaKind = 'install_pwa' | 'enable_notifications' | 'plan_ready';

// Shared in-chat call-to-action card. Anchored to a specific assistant message via
// metadata.cta. Three branches: PWA install, notifications opt-in, and plan-ready. The
// install/notify branches render nothing when the client capability check fails; plan_ready
// always renders (it has no capability gate).
export function CtaCard({
  cta,
  vapidPublicKey,
  notifyMuted = false,
}: {
  cta?: CtaKind;
  vapidPublicKey: string;
  // Server-computed mute flag (isNotifyPromptMuted). A muted message still carries
  // cta='enable_notifications' in metadata, so without this the card would re-render on reload.
  notifyMuted?: boolean;
}) {
  const isClient = useIsClient();
  if (!isClient || !cta) return null;
  if (cta === 'install_pwa') return <InstallCta />;
  if (cta === 'enable_notifications')
    return <NotifyCta vapidPublicKey={vapidPublicKey} notifyMuted={notifyMuted} />;
  if (cta === 'plan_ready') return <PlanReadyCta />;
  return null;
}

// Shared card chrome so the install and notify CTAs look identical.
const CARD_CLASS =
  'mt-2 flex items-center gap-3 rounded-lg border border-neutral-800 bg-neutral-900 px-3 py-2 text-sm text-neutral-300';

// First-plan handoff. Stamped server-side on the assistant message of the turn that created
// the goal's first plan (0 -> >0 plan items). No capability gate — always renders the jump to
// /today, which lands on Dziś or the Nadchodzące preview as appropriate.
function PlanReadyCta() {
  const t = useTranslations('Cta');
  return (
    <div className={CARD_CLASS}>
      <span className="flex-1">{t('planReadyTitle')}</span>
      <Link
        href="/today"
        className="rounded-md bg-emerald-600 px-3 py-1 font-medium text-white transition-colors hover:bg-emerald-500"
      >
        {t('planReadyCta')}
      </Link>
    </div>
  );
}

// Mobile-only PWA install nudge, rendered inside the chat thread (not the always-on layout
// banner it replaced). Capability-gated: shows a native-install button on Android/Chromium once
// beforeinstallprompt is captured, the manual Share steps on iOS Safari, nothing otherwise.
function InstallCta() {
  const t = useTranslations('Cta');
  // Re-render when the deferred prompt is captured (button appears) or cleared via appinstalled
  // / after triggering install (card disappears).
  const [, forceUpdate] = useReducer((n: number) => n + 1, 0);
  useEffect(() => onInstallChange(forceUpdate), []);
  const [dismissed, setDismissed] = useState(false);

  if (dismissed || readInstallDismissed()) return null;
  if (!isMobile() || isStandalone()) return null;

  const canPrompt = hasDeferredPrompt();
  const ios = isIosSafari();
  // Mobile, not iOS Safari, event not captured yet: nothing actionable to offer.
  if (!canPrompt && !ios) return null;

  function dismiss() {
    rememberInstallDismissed();
    setDismissed(true);
  }

  return (
    <div className={CARD_CLASS}>
      {canPrompt ? (
        <>
          <span className="flex-1">{t('installTitle')}</span>
          <button
            type="button"
            onClick={() => void promptInstall()}
            className="rounded-md bg-emerald-600 px-3 py-1 font-medium text-white transition-colors hover:bg-emerald-500"
          >
            {t('installButton')}
          </button>
        </>
      ) : (
        <span className="flex-1">{t('installIos')}</span>
      )}
      <button
        type="button"
        onClick={dismiss}
        aria-label={t('dismiss')}
        className="text-neutral-500 transition-colors hover:text-neutral-300"
      >
        ✕
      </button>
    </div>
  );
}

// In-chat notifications opt-in. Server stamps this CTA when VAPID is configured, the user is
// not subscribed (any device), and hasn't muted; the client adds device-level gating: push
// support, THIS device's subscription, and the iOS install-first requirement. Enabling routes
// through enablePush (which POSTs /api/push/subscribe); after success we point at Settings for
// the off-switch. "Nie przypominaj" mutes server-side via /api/cta/mute.
type NotifyState = 'idle' | 'granted' | 'denied' | 'unsupported' | 'error' | 'needs_ios_install';

function NotifyCta({ vapidPublicKey, notifyMuted }: { vapidPublicKey: string; notifyMuted?: boolean }) {
  const t = useTranslations('Cta');
  const tNotif = useTranslations('Notifications');
  const [subscribed, setSubscribed] = useState<boolean | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [state, setState] = useState<NotifyState>('idle');

  // Determine whether THIS device already has a push subscription. While unknown the card
  // stays hidden so an already-subscribed device never flashes the button.
  useEffect(() => {
    if (!vapidPublicKey) return;
    let alive = true;
    void (async () => {
      try {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        if (alive) setSubscribed(sub != null);
      } catch {
        if (alive) setSubscribed(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [vapidPublicKey]);

  if (!vapidPublicKey || dismissed || notifyMuted) return null;

  if (state === 'granted') {
    return (
      <div className={CARD_CLASS}>
        <span className="flex-1">{t('notifyEnabled')}</span>
        <Link href="/notifications" className="font-medium text-emerald-400 hover:text-emerald-300">
          {tNotif('title')}
        </Link>
      </div>
    );
  }

  // The iOS-install hint must show before the subscription probe resolves — an un-installed
  // iPhone has no service worker to query, so don't wait on `subscribed`.
  if (needsIosInstall()) {
    return (
      <div className={CARD_CLASS}>
        <span className="flex-1">{t('notifyIosInstall')}</span>
      </div>
    );
  }

  // A non-granted attempt: surface why, keeping the dismiss affordance. ('needs_ios_install'
  // is normally caught by the needsIosInstall() gate above; handled here too so the enum
  // member never silently maps to the generic error text.)
  if (state !== 'idle') {
    const msg =
      state === 'denied'
        ? tNotif('denied')
        : state === 'unsupported'
          ? tNotif('unsupported')
          : state === 'needs_ios_install'
            ? t('notifyIosInstall')
            : tNotif('error');
    return (
      <div className={CARD_CLASS}>
        <span className="flex-1">{msg}</span>
        <button
          type="button"
          onClick={hide}
          aria-label={t('dismiss')}
          className="text-neutral-500 transition-colors hover:text-neutral-300"
        >
          ✕
        </button>
      </div>
    );
  }

  // Idle: show the button only once we know the device isn't already subscribed and push is
  // supported.
  if (subscribed === null || subscribed || !pushSupported()) return null;

  async function enable() {
    const result = await enablePush(vapidPublicKey);
    setState(result);
  }

  // Local-only hide: used by the error/denied/unsupported card so a user who later fixes browser
  // permissions is re-offered on the next comeback (and on reload — state resets, no server mute).
  function hide() {
    setDismissed(true);
  }

  // "Nie przypominaj" from the idle card: permanent opt-out, persisted server-side via
  // /api/cta/mute (sets notify_prompt_muted_at) so the offer never returns.
  async function declineForever() {
    setDismissed(true);
    try {
      await fetch('/api/cta/mute', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'enable_notifications' }),
      });
    } catch {
      /* best-effort; the card is already hidden locally */
    }
  }

  return (
    <div className={CARD_CLASS}>
      <span className="flex-1">{t('notifyTitle')}</span>
      <button
        type="button"
        onClick={() => void enable()}
        className="rounded-md bg-emerald-600 px-3 py-1 font-medium text-white transition-colors hover:bg-emerald-500"
      >
        {t('notifyButton')}
      </button>
      <button
        type="button"
        onClick={() => void declineForever()}
        aria-label={t('dismiss')}
        className="text-neutral-500 transition-colors hover:text-neutral-300"
      >
        ✕
      </button>
    </div>
  );
}
