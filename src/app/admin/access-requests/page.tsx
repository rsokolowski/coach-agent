import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { auth } from '@/server/auth';
import { isAdmin } from '@/server/admin';
import { listAccessRequests, type AccessRequestRow } from '@/server/access-requests/store';
import { formatUserDateTime } from '@/lib/format';
import { Button } from '@/components/ui/button';
import { approveRequest, rejectRequest } from './actions';

// DB + filesystem access (allowlist write) ⇒ Node runtime.
export const runtime = 'nodejs';

export default async function AdminAccessRequestsPage() {
  const session = await auth();
  if (!isAdmin(session?.user?.email)) notFound();

  const t = await getTranslations('Admin');
  const rows = await listAccessRequests();

  return (
    <div className="mx-auto max-w-3xl px-5 py-10">
      <h1 className="text-2xl font-semibold">{t('title')}</h1>
      <p className="mt-1 text-sm text-muted-foreground">{t('subtitle')}</p>

      {rows.length === 0 ? (
        <p className="mt-8 text-sm text-muted-foreground">{t('empty')}</p>
      ) : (
        <ul className="mt-8 flex flex-col gap-3">
          {rows.map((row) => (
            <RequestCard key={row.id} row={row} t={t} />
          ))}
        </ul>
      )}
    </div>
  );
}

function RequestCard({
  row,
  t,
}: {
  row: AccessRequestRow;
  t: Awaited<ReturnType<typeof getTranslations>>;
}) {
  // Keyed by the status union (schema.$type) so adding a status is a compile error here, not a
  // silent fall-through to the wrong label.
  const STATUS_LABEL_KEY: Record<AccessRequestRow['status'], string> = {
    pending: 'statusPending',
    approved: 'statusApproved',
    rejected: 'statusRejected',
  };
  const statusLabel = t(STATUS_LABEL_KEY[row.status]);

  return (
    <li className="rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium break-all">{row.email}</p>
          {row.name ? <p className="text-sm text-muted-foreground">{row.name}</p> : null}
          <p className="mt-1 text-sm break-words">{row.source}</p>
          <p className="mt-2 text-xs text-muted-foreground">
            {formatUserDateTime(row.createdAt)} · {statusLabel}
            {row.reviewedBy ? ` · ${t('reviewedBy', { email: row.reviewedBy })}` : ''}
          </p>
        </div>

        {row.status === 'pending' ? (
          <div className="flex shrink-0 gap-2">
            <form
              action={async () => {
                'use server';
                await approveRequest(row.id);
              }}
            >
              <Button type="submit" size="sm">
                {t('approve')}
              </Button>
            </form>
            <form
              action={async () => {
                'use server';
                await rejectRequest(row.id);
              }}
            >
              <Button type="submit" size="sm" variant="destructive">
                {t('reject')}
              </Button>
            </form>
          </div>
        ) : null}
      </div>
    </li>
  );
}
