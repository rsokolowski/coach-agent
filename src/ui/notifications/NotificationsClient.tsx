'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { useIsClient } from '@/lib/useIsClient';
import { enablePush, disablePush, needsIosInstall, pushSupported } from '@/ui/notifications/enablePush';

type Status = 'idle' | 'enabled' | 'denied' | 'working' | 'error';

export function NotificationsClient({
  vapidPublicKey,
  initiallyEnabled,
}: {
  vapidPublicKey: string | null;
  initiallyEnabled: boolean;
}) {
  const t = useTranslations('Notifications');
  const isClient = useIsClient();
  const [status, setStatus] = useState<Status>(initiallyEnabled ? 'enabled' : 'idle');
  // Client-only browser APIs are read during render (gated by isClient) instead of in an effect,
  // matching InstallHint's useIsClient pattern — avoids setState-in-effect and hydration drift.
  const supported = isClient ? pushSupported() : true;
  const showIosInstall = isClient ? needsIosInstall() : false;

  async function enable() {
    if (!vapidPublicKey) return;
    setStatus('working');
    const result = await enablePush(vapidPublicKey);
    // unsupported/needs_ios_install can't reach here — the button only renders when
    // `supported && !showIosInstall` — so they fall through to 'error' defensively.
    setStatus(result === 'granted' ? 'enabled' : result === 'denied' ? 'denied' : 'error');
  }

  async function disable() {
    setStatus('working');
    await disablePush();
    setStatus('idle');
  }

  return (
    <div className="mx-auto max-w-md px-4 py-6">
      <h1 className="mb-2 text-lg font-semibold text-neutral-100">{t('title')}</h1>
      <p className="mb-4 text-sm text-neutral-400">{t('description')}</p>

      {!vapidPublicKey ? (
        <p className="text-sm text-amber-400">{t('notConfigured')}</p>
      ) : !supported ? (
        <p className="text-sm text-amber-400">{t('unsupported')}</p>
      ) : showIosInstall ? (
        <p className="text-sm text-neutral-300">{t('iosInstallHint')}</p>
      ) : status === 'denied' ? (
        <p className="text-sm text-amber-400">{t('denied')}</p>
      ) : status === 'enabled' ? (
        <div className="space-y-3">
          <p className="text-sm text-emerald-400">{t('enabled')}</p>
          <button
            type="button"
            onClick={disable}
            className="rounded-md border border-neutral-700 px-4 py-2 text-sm text-neutral-200 hover:border-neutral-500"
          >
            {t('disable')}
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          {status === 'error' && <p className="text-sm text-amber-400">{t('error')}</p>}
          <button
            type="button"
            onClick={enable}
            disabled={status === 'working'}
            className="rounded-md bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            {t('enable')}
          </button>
        </div>
      )}
    </div>
  );
}
