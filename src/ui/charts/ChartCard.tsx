'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { MessageCircleQuestion } from 'lucide-react';
import { ChartLine, type ChartPoint } from './ChartLine';
import { ChartCardView } from './ChartCardView';

type Point = ChartPoint;

type ChartData = {
  chartId: string;
  name: string;
  points: Point[];
};

export function ChartCard({ id, name }: { id: string; name: string }) {
  const t = useTranslations('Charts');
  const [data, setData] = useState<ChartData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/charts/${id}/data`)
      .then(async (resp) => {
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return resp.json() as Promise<ChartData>;
      })
      .then((d) => {
        if (!cancelled) setData(d);
      })
      .catch((err) => {
        // Keep the technical detail in the console; the UI shows only a friendly message.
        console.error('chart data load failed', err);
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  const prefill = encodeURIComponent(t('askAiPrompt', { name }));
  const askHref = `/chat?prefill=${prefill}`;

  return (
    <ChartCardView
      name={name}
      action={
        <Link
          href={askHref}
          className="text-xs text-sky-300 hover:text-sky-200 inline-flex items-center gap-1"
        >
          <MessageCircleQuestion className="size-3.5" aria-hidden />
          {t('askAi')}
        </Link>
      }
    >
      {error ? (
        <p className="text-sm text-rose-300">{t('loadError')}</p>
      ) : !data ? (
        <p className="text-sm text-neutral-500">…</p>
      ) : data.points.length === 0 ? (
        <p className="text-sm text-neutral-500">{t('noData')}</p>
      ) : (
        <ChartLine points={data.points} seriesName={name} />
      )}
    </ChartCardView>
  );
}
