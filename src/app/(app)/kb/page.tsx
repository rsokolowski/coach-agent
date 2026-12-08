import { requireOnboarded } from '@/server/auth-gate';
import { buildKbIndex, getDataRoot } from '@/server/kb/fs';
import { getTranslations } from 'next-intl/server';
import { KbTree } from '@/ui/kb/KbTree';

export default async function KbPage() {
  const { userId } = await requireOnboarded();
  const entries = await buildKbIndex(getDataRoot(), userId);
  const t = await getTranslations('Kb');
  return (
    <section className="flex flex-col gap-4">
      <h1 className="text-2xl font-semibold">{t('title')}</h1>
      <KbTree entries={entries} />
    </section>
  );
}
