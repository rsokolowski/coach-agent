import { notFound } from 'next/navigation';
import Link from 'next/link';
import { getTranslations } from 'next-intl/server';
import { auth } from '@/server/auth';
import { isAdmin } from '@/server/admin';

export const runtime = 'nodejs';

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const session = await auth();
  if (!isAdmin(session?.user?.email)) notFound();
  const t = await getTranslations('AdminUsage');

  return (
    <div className="mx-auto max-w-6xl px-5 py-6">
      <nav className="mb-6 flex gap-4 text-sm">
        <Link href="/admin/access-requests" className="text-muted-foreground hover:underline">
          {t('navAccessRequests')}
        </Link>
        <Link href="/admin/usage" className="text-muted-foreground hover:underline">
          {t('navUsage')}
        </Link>
        <Link href="/admin/system" className="text-muted-foreground hover:underline">
          {t('navSystem')}
        </Link>
      </nav>
      {children}
    </div>
  );
}
