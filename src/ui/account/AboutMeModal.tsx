'use client';

import { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useTranslations } from 'next-intl';
import { Modal } from '@/ui/common/Modal';
import { Portal } from '@/ui/common/Portal';
import { formatUserDateTime } from '@/lib/format';

type Basics = { age?: number; sex?: 'male' | 'female'; weight_kg?: number; height_cm?: number };
type AboutData = { notes: string; basics: Basics; updatedAt: string | null };

export function AboutMeModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useTranslations('AboutMe');
  const [data, setData] = useState<AboutData | null>(null);
  const [error, setError] = useState(false);
  const [prevOpen, setPrevOpen] = useState(open);

  // Reset to loading when (re)opening — a render-phase adjustment so the effect
  // never sets state synchronously. The effect below then refetches, so the
  // panel reflects coach note edits made mid-session.
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      setData(null);
      setError(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    fetch('/api/profile/about', { headers: { accept: 'application/json' } })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        return (await res.json()) as AboutData;
      })
      .then((body) => {
        if (!cancelled) setData(body);
      })
      .catch(() => {
        if (!cancelled) setError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  if (!open) return null;

  const phase = error ? 'error' : data ? 'ready' : 'loading';

  return (
    <Portal>
      <Modal ariaLabel={t('title')} headerTitle={t('title')} onClose={onClose}>
        {phase === 'loading' && <p className="text-sm text-neutral-400">{t('loading')}</p>}
        {phase === 'error' && (
          <p role="alert" className="text-sm text-red-400">
            {t('error')}
          </p>
        )}
        {phase === 'ready' && data && <AboutContent data={data} />}
      </Modal>
    </Portal>
  );
}

function AboutContent({ data }: { data: AboutData }) {
  const t = useTranslations('AboutMe');
  const { notes, basics, updatedAt } = data;

  const rows: { label: string; value: string }[] = [];
  if (typeof basics.age === 'number') rows.push({ label: t('age'), value: String(basics.age) });
  if (basics.sex === 'male' || basics.sex === 'female') rows.push({ label: t('sex'), value: t(basics.sex) });
  if (typeof basics.weight_kg === 'number') rows.push({ label: t('weight'), value: `${basics.weight_kg} kg` });
  if (typeof basics.height_cm === 'number') rows.push({ label: t('height'), value: `${basics.height_cm} cm` });

  const hasNotes = notes.trim().length > 0;
  if (!hasNotes && rows.length === 0) {
    return <p className="text-sm text-neutral-400">{t('empty')}</p>;
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="text-xs text-neutral-500">{t('intro')}</p>
      {rows.length > 0 && (
        <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm">
          {rows.map((r) => (
            <div key={r.label} className="flex justify-between gap-2 border-b border-neutral-800/70 py-1">
              <dt className="text-neutral-400">{r.label}</dt>
              <dd className="text-neutral-100">{r.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {hasNotes && (
        <article className="prose prose-invert max-w-none">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{notes}</ReactMarkdown>
        </article>
      )}
      {updatedAt && (
        <p className="text-xs text-neutral-500">
          {t('updatedAt')}: {formatUserDateTime(new Date(updatedAt))}
        </p>
      )}
    </div>
  );
}
