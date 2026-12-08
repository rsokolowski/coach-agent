import { requireOnboarded } from '@/server/auth-gate';
import { readGoalWorkbook } from '@/server/db/queries';
import { getTranslations } from 'next-intl/server';
import { WorkbookView } from '@/ui/workbook/WorkbookView';

export default async function WorkbookPage() {
  const { selectedGoalId } = await requireOnboarded();
  const wb = await readGoalWorkbook(selectedGoalId);
  const t = await getTranslations('Workbook');
  return (
    <section className="flex flex-col gap-4">
      <h1 className="text-2xl font-semibold">{t('title')}</h1>
      <WorkbookView markdown={wb?.markdown ?? ''} updatedAt={wb?.updatedAt ?? null} />
    </section>
  );
}
