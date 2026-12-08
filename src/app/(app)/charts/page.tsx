import { getTranslations } from 'next-intl/server';
import { requireOnboarded } from '@/server/auth-gate';
import { listChartDefs } from '@/server/db/queries';
import { ChartsBoard } from '@/ui/charts/ChartsBoard';

export const dynamic = 'force-dynamic';

export default async function ChartsPage() {
  const { selectedGoalId } = await requireOnboarded();
  const t = await getTranslations('Charts');
  const defs = await listChartDefs(selectedGoalId);
  const charts = defs.map((d) => ({ id: d.id, name: d.name }));
  return (
    <section>
      <h1 className="sr-only">{t('title')}</h1>
      <ChartsBoard charts={charts} />
    </section>
  );
}
