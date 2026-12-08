import type { Metadata } from 'next';
import Link from 'next/link';
import { getTranslations } from 'next-intl/server';
import { getControllerIdentity, TERMS_VERSION } from '@/server/legal';

// The controller identity comes from runtime env vars (the prod host .env, injected via
// compose env_file), not the build. Force dynamic rendering so getControllerIdentity()
// reads process.env per-request — otherwise this page is statically prerendered at
// `next build` time (when the runtime env is absent) and serves the baked
// "[nie skonfigurowano]" placeholder regardless of what the container later sees.
export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('Privacy');
  return { title: t('title') };
}

export default async function PrivacyPage() {
  const t = await getTranslations('Privacy');
  const identity = getControllerIdentity();
  const notConfigured = t('controllerNotConfigured');

  const controllerRows: { label: string; value: string }[] = [
    { label: t('controllerName'), value: identity.name ?? notConfigured },
    { label: t('controllerContact'), value: identity.contact ?? notConfigured },
    { label: t('controllerLocation'), value: identity.location ?? notConfigured },
  ];

  const categories = [
    t('categoryEmail'),
    t('categoryProfile'),
    t('categoryGoals'),
    t('categoryInjuries'),
    t('categoryPhotos'),
    t('categoryChat'),
    t('categoryNotes'),
  ];

  const subProcessors = [t('subProcessorGoogle'), t('subProcessorOpenRouter')];

  const rights = [
    t('rightAccess'),
    t('rightRectification'),
    t('rightErasure'),
    t('rightPortability'),
    t('rightWithdraw'),
    t('rightComplaint'),
  ];

  return (
    <div className="flex flex-col gap-6">
      <p className="rounded-md border border-amber-700/50 bg-amber-950/40 px-3 py-2 text-xs leading-relaxed text-amber-300">
        {t('draftBanner')}
      </p>

      <h1 className="text-2xl font-semibold tracking-tight">{t('title')}</h1>
      <p className="text-sm leading-relaxed text-neutral-400">{t('intro')}</p>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold text-neutral-200">{t('controllerHeading')}</h2>
        <p className="text-sm leading-relaxed text-neutral-400">{t('controllerIntro')}</p>
        <dl className="flex flex-col gap-1 text-sm text-neutral-400">
          {controllerRows.map((row) => (
            <div key={row.label} className="flex gap-2">
              <dt className="shrink-0 text-neutral-500">{row.label}:</dt>
              <dd className="text-neutral-300">{row.value}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold text-neutral-200">{t('basisHeading')}</h2>
        <p className="text-sm leading-relaxed text-neutral-400">{t('basisHealth')}</p>
        <p className="text-sm leading-relaxed text-neutral-400">{t('basisLegitimate')}</p>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold text-neutral-200">{t('categoriesHeading')}</h2>
        <p className="text-sm leading-relaxed text-neutral-400">{t('categoriesIntro')}</p>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-sm leading-relaxed text-neutral-400">
          {categories.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold text-neutral-200">{t('subProcessorsHeading')}</h2>
        <p className="text-sm leading-relaxed text-neutral-400">{t('subProcessorsIntro')}</p>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-sm leading-relaxed text-neutral-400">
          {subProcessors.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
        <p className="text-sm leading-relaxed text-neutral-400">
          {t('subProcessorsSafeguardNote')}
        </p>
        <p className="text-sm leading-relaxed text-neutral-400">
          {t('subProcessorsLinkLead')}{' '}
          <Link href="/sub-processors" className="underline hover:text-neutral-200">
            {t('subProcessorsLinkText')}
          </Link>
          .
        </p>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold text-neutral-200">{t('retentionHeading')}</h2>
        <p className="text-sm leading-relaxed text-neutral-400">{t('retentionBody')}</p>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold text-neutral-200">{t('rightsHeading')}</h2>
        <p className="text-sm leading-relaxed text-neutral-400">{t('rightsIntro')}</p>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-sm leading-relaxed text-neutral-400">
          {rights.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold text-neutral-200">{t('breachHeading')}</h2>
        <p className="text-sm leading-relaxed text-neutral-400">{t('breachBody')}</p>
      </section>

      <p className="text-xs text-neutral-600">
        {t('versionLabel')}: {TERMS_VERSION}
      </p>
    </div>
  );
}
