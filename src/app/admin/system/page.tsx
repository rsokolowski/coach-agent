import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { auth } from '@/server/auth';
import { isAdmin } from '@/server/admin';
import { killSwitchPath, isKillSwitchActiveNow } from '@/server/llm/killswitch';
import { KillSwitchControl } from './KillSwitchControl';

// Filesystem access (the kill-switch file) ⇒ Node runtime.
export const runtime = 'nodejs';

export default async function AdminSystemPage() {
  const session = await auth();
  if (!isAdmin(session?.user?.email)) notFound();

  const t = await getTranslations('AdminSystem');
  const configured = killSwitchPath() !== null;
  const active = isKillSwitchActiveNow();

  return (
    <div className="mx-auto max-w-3xl px-5 py-10">
      <h1 className="text-2xl font-semibold">{t('title')}</h1>
      <p className="mt-1 text-sm text-muted-foreground">{t('subtitle')}</p>

      <div className="mt-8 rounded-xl border border-border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="font-medium">{t('killSwitchTitle')}</p>
            <p className="mt-1 text-sm text-muted-foreground">{t('killSwitchDesc')}</p>
          </div>
          {configured ? (
            <div className="flex shrink-0 items-center gap-3">
              <span
                className={
                  active
                    ? 'text-sm font-medium text-destructive'
                    : 'text-sm font-medium text-emerald-600'
                }
              >
                {active ? t('stateHalted') : t('stateActive')}
              </span>
              <KillSwitchControl active={active} />
            </div>
          ) : (
            <p className="shrink-0 text-sm text-muted-foreground">{t('notConfigured')}</p>
          )}
        </div>
      </div>
    </div>
  );
}
