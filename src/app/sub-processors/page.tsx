import type { Metadata } from 'next';
import Link from 'next/link';
import { getTranslations } from 'next-intl/server';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('SubProcessors');
  return { title: t('title') };
}

export default async function SubProcessorsPage() {
  const t = await getTranslations('SubProcessors');

  const entries: { name: string; purpose: string; country: string; safeguard: string; note?: string }[] = [
    {
      name: t('googleName'),
      purpose: t('googlePurpose'),
      country: t('googleCountry'),
      safeguard: t('googleSafeguard'),
    },
    {
      name: t('openRouterName'),
      purpose: t('openRouterPurpose'),
      country: t('openRouterCountry'),
      safeguard: t('openRouterSafeguard'),
      note: t('openRouterNote'),
    },
    {
      name: t('infraName'),
      purpose: t('infraPurpose'),
      country: t('infraCountry'),
      safeguard: t('infraSafeguard'),
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <p className="rounded-md border border-amber-700/50 bg-amber-950/40 px-3 py-2 text-xs leading-relaxed text-amber-300">
        {t('draftBanner')}
      </p>

      <h1 className="text-2xl font-semibold tracking-tight">{t('title')}</h1>
      <p className="text-sm leading-relaxed text-neutral-400">{t('intro')}</p>

      <ul className="flex flex-col gap-4">
        {entries.map((entry) => (
          <li
            key={entry.name}
            className="flex flex-col gap-2 rounded-md border border-neutral-800 bg-neutral-900/40 px-4 py-3"
          >
            <h2 className="text-sm font-semibold text-neutral-200">{entry.name}</h2>
            <dl className="flex flex-col gap-1 text-sm text-neutral-400">
              <div className="flex gap-2">
                <dt className="shrink-0 text-neutral-500">{t('purposeLabel')}:</dt>
                <dd className="text-neutral-300">{entry.purpose}</dd>
              </div>
              <div className="flex gap-2">
                <dt className="shrink-0 text-neutral-500">{t('countryLabel')}:</dt>
                <dd className="text-neutral-300">{entry.country}</dd>
              </div>
              <div className="flex gap-2">
                <dt className="shrink-0 text-neutral-500">{t('safeguardLabel')}:</dt>
                <dd className="text-neutral-300">{entry.safeguard}</dd>
              </div>
            </dl>
            {entry.note ? <p className="text-xs leading-relaxed text-neutral-500">{entry.note}</p> : null}
          </li>
        ))}
      </ul>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold text-neutral-200">{t('scopeHeading')}</h2>
        <p className="text-sm leading-relaxed text-neutral-400">{t('scopeBody')}</p>
      </section>

      <p className="text-sm">
        <Link href="/privacy" className="text-neutral-400 underline hover:text-neutral-200">
          {t('back')}
        </Link>
      </p>
    </div>
  );
}
