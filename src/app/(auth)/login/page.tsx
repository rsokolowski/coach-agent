import Link from 'next/link';
import { signIn } from '@/server/auth';
import { getTranslations } from 'next-intl/server';
import { Button } from '@/components/ui/button';

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const t = await getTranslations('Login');
  const { error } = await searchParams;
  return (
    <div className="w-full max-w-sm flex flex-col gap-6 items-center text-center">
      <h1 className="text-3xl font-semibold">{t('title')}</h1>
      <p className="text-neutral-400">{t('subtitle')}</p>
      {error ? (
        <p className="text-red-400 text-sm">
          {error === 'AccessDenied' ? t('errorAccessDenied') : t('errorGeneric')}
        </p>
      ) : null}
      <form
        action={async () => {
          'use server';
          await signIn('google', { redirectTo: '/chat' });
        }}
      >
        <Button type="submit" size="lg">{t('googleButton')}</Button>
      </form>
      <nav className="flex gap-4 text-xs text-neutral-500">
        <Link href="/privacy" className="underline hover:text-neutral-300">
          {t('privacyLink')}
        </Link>
        <Link href="/sub-processors" className="underline hover:text-neutral-300">
          {t('subProcessorsLink')}
        </Link>
      </nav>
    </div>
  );
}
