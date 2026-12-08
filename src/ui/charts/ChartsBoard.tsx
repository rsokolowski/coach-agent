import { useTranslations } from 'next-intl';
import { ChartCard } from './ChartCard';

export function ChartsBoard({ charts }: { charts: Array<{ id: string; name: string }> }) {
  const t = useTranslations('Charts');
  if (charts.length === 0) {
    return (
      <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-100">
        {t('emptyBanner')}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      {charts.map((c) => (
        <ChartCard key={c.id} id={c.id} name={c.name} />
      ))}
    </div>
  );
}
