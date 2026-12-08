import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { auth, signOut } from '@/server/auth';
import { hasAcceptedCurrentTerms } from '@/server/db/queries';
import { TERMS_VERSION } from '@/server/legal';
import { Button, buttonVariants } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { cn } from '@/lib/utils';
import { acceptAction } from './accept-action';

export default async function TermsPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: 'terms' | 'health' | 'adult' }>;
}) {
  const session = await auth();
  if (!session?.user?.id) redirect('/login');
  const accepted = await hasAcceptedCurrentTerms(session.user.id);
  const { error } = await searchParams;
  const t = await getTranslations('Terms');

  async function declineAction() {
    'use server';
    await signOut({ redirectTo: '/' });
  }

  const sections = [
    { heading: t('healthHeading'), body: t('healthBody') },
    { heading: t('appHeading'), body: t('appBody') },
    { heading: t('dataHeading'), body: t('dataBody') },
  ];

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold tracking-tight">{t('title')}</h1>
      <p className="text-neutral-400">{t('intro')}</p>

      <div className="flex flex-col gap-5">
        {sections.map((s) => (
          <section key={s.heading} className="flex flex-col gap-1.5">
            <h2 className="text-sm font-semibold text-neutral-200">{s.heading}</h2>
            <p className="text-sm leading-relaxed text-neutral-400">{s.body}</p>
          </section>
        ))}
      </div>

      <p className="text-xs text-neutral-600">
        {t('version')}: {TERMS_VERSION}
      </p>

      {accepted ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-neutral-400">{t('alreadyAccepted')}</p>
          <Link href="/chat" className={cn(buttonVariants({ size: 'lg' }), 'w-full')}>
            {t('back')}
          </Link>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-neutral-300">{t('consentsLead')}</p>
          <form action={acceptAction} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              {/* htmlFor targets the Base UI checkbox's hidden <input> (labelable) so tapping the text
                  toggles the box; aria-labelledby names the visible role="checkbox" control. */}
              <div className="flex items-start gap-2 text-sm text-neutral-300">
                <Checkbox
                  id="terms-accept-box"
                  name="acceptTerms"
                  value="on"
                  aria-labelledby="terms-accept-label"
                  className="mt-0.5"
                />
                <label id="terms-accept-label" htmlFor="terms-accept-box">
                  {t('acceptTerms')}
                </label>
              </div>
              {error === 'terms' ? (
                <p className="text-sm text-red-400">{t('termsError')}</p>
              ) : null}
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-start gap-2 text-sm text-neutral-300">
                <Checkbox
                  id="consent-health-box"
                  name="consentHealth"
                  value="on"
                  aria-labelledby="consent-health-label"
                  className="mt-0.5"
                />
                <label id="consent-health-label" htmlFor="consent-health-box">
                  {t('consentHealth')}
                </label>
              </div>
              {/* The detail+links sit OUTSIDE the label so they're not part of the checkbox's accessible name (and clicking a link navigates instead of toggling). */}
              <p className="pl-6 text-xs leading-relaxed text-neutral-500">
                {t.rich('consentHealthDetail', {
                  privacyLink: (chunks) => (
                    <Link href="/privacy" className="underline hover:text-neutral-300">
                      {chunks}
                    </Link>
                  ),
                  subProcessorsLink: (chunks) => (
                    <Link href="/sub-processors" className="underline hover:text-neutral-300">
                      {chunks}
                    </Link>
                  ),
                })}
              </p>
              {error === 'health' ? (
                <p className="text-sm text-red-400">{t('healthError')}</p>
              ) : null}
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-start gap-2 text-sm text-neutral-300">
                <Checkbox
                  id="adult18-box"
                  name="adult18"
                  value="on"
                  aria-labelledby="adult18-label"
                  className="mt-0.5"
                />
                <label id="adult18-label" htmlFor="adult18-box">
                  {t('adult18')}
                </label>
              </div>
              {error === 'adult' ? (
                <p className="text-sm text-red-400">{t('adultError')}</p>
              ) : null}
            </div>

            <Button type="submit" size="lg" className="w-full">
              {t('accept')}
            </Button>
          </form>
          <form action={declineAction}>
            <Button type="submit" variant="ghost" size="lg" className="w-full">
              {t('decline')}
            </Button>
          </form>
        </div>
      )}
    </div>
  );
}
