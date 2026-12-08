'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import type { KbIndexEntry } from '@/server/kb/fs';
import { formatUserDate } from '@/lib/format';

export function KbTree({ entries }: { entries: KbIndexEntry[] }) {
  const t = useTranslations('Kb');
  const [q, setQ] = useState('');
  const filtered = useMemo(() => {
    if (!q.trim()) return entries;
    const lower = q.toLowerCase();
    return entries.filter(
      (e) =>
        e.relPath.toLowerCase().includes(lower) || e.description.toLowerCase().includes(lower),
    );
  }, [entries, q]);

  if (entries.length === 0) {
    return <p className="text-neutral-500">{t('empty')}</p>;
  }

  return (
    <div className="flex flex-col gap-3">
      <input
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder={t('search')}
        className="w-full rounded border border-neutral-800 bg-neutral-900 px-3 py-2 text-sm"
      />
      <ul className="flex flex-col gap-3">
        {filtered.map((e) => (
          <li key={e.relPath}>
            <Link
              href={`/kb/${e.relPath.replace(/\.md$/, '')}`}
              className="flex flex-col gap-1 rounded border border-neutral-800 bg-neutral-900/50 p-3 hover:bg-neutral-900"
            >
              <span className="font-mono text-sm text-sky-300">{e.relPath}</span>
              <span className="text-sm text-neutral-300">{e.description}</span>
              <span className="text-xs text-neutral-500">
                {t('lastModified')}: {formatUserDate(e.lastModified)}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
