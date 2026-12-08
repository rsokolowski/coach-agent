'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import type { AdminUsage, UserUsage, DayStat } from '@/server/admin/usage';
import { formatUsd, formatUserDateTime } from '@/lib/format';
import { SOURCE_LABEL_KEY, type LlmSource } from '@/lib/llm-sources';

export function UsageTable({ data }: { data: AdminUsage }) {
  const t = useTranslations('AdminUsage');
  if (data.users.length === 0) return <p className="text-sm text-muted-foreground">{t('empty')}</p>;

  return (
    <div>
      <h1 className="text-2xl font-semibold">{t('title')}</h1>
      <p className="mt-1 text-sm text-muted-foreground">{t('subtitle')}</p>
      <ul className="mt-6 flex flex-col gap-2">
        {data.users.map((u) => <UserRow key={u.userId} u={u} t={t} />)}
      </ul>
      <div className="mt-6 space-y-1 text-xs text-muted-foreground">
        {data.totalUsers > data.users.length
          ? <p>{t('shownOf', { shown: data.users.length, total: data.totalUsers })}</p> : null}
        {data.orphanCostUsd > 0 ? <p>{t('orphanCost', { cost: formatUsd(data.orphanCostUsd) })}</p> : null}
      </div>
    </div>
  );
}

function UserRow({ u, t }: { u: UserUsage; t: ReturnType<typeof useTranslations> }) {
  const [open, setOpen] = useState(false);
  const tokens = `${u.inTokens.toLocaleString('pl-PL')} / ${u.outTokens.toLocaleString('pl-PL')}`;
  return (
    <li className="rounded-xl border border-border bg-card">
      <button
        type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}
        className="flex w-full flex-wrap items-center justify-between gap-3 p-4 pb-1 text-left"
      >
        <span className="min-w-0">
          <span className="font-medium break-all">{u.email}</span>
          {u.name ? <span className="ml-2 text-sm text-muted-foreground">{u.name}</span> : null}
        </span>
        <span className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
          <span className="font-semibold">{formatUsd(u.costUsd)}</span>
          <span className="text-muted-foreground">{t('colCalls')}: {u.calls}</span>
          <span className="text-muted-foreground">{t('colTokens')}: {tokens}</span>
          <span className="text-muted-foreground">{t('colMessages')}: {u.messages}</span>
          <span className="text-muted-foreground">{t('colSessions')}: {u.sessions}</span>
          <span className="text-muted-foreground">{t('colPhotos')}: {u.photos}</span>
          <span className="text-muted-foreground">{t('colGoals')}: {u.goals}</span>
        </span>
      </button>
      <p className="px-4 pb-3 text-xs text-muted-foreground">
        {t('colLastActive')}: {u.lastActive ? formatUserDateTime(u.lastActive) : t('never')}
        {u.activeGoalName ? ` · ${u.activeGoalName}` : ''}
      </p>
      {open ? (
        u.days.length === 0
          ? <p className="px-4 pb-4 text-sm text-muted-foreground">{t('noActivity')}</p>
          : <ul className="border-t border-border">{u.days.map((d) => <DayRow key={d.date} d={d} t={t} />)}</ul>
      ) : null}
    </li>
  );
}

function DayRow({ d, t }: { d: DayStat; t: ReturnType<typeof useTranslations> }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="border-b border-border last:border-b-0">
      <button
        type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-sm"
      >
        <span className="font-medium">{d.date}</span>
        <span className="flex gap-4 text-muted-foreground">
          <span>{formatUsd(d.costUsd)}</span>
          <span>{t('colCalls')}: {d.calls}</span>
          <span>{d.inTokens.toLocaleString('pl-PL')} / {d.outTokens.toLocaleString('pl-PL')}</span>
        </span>
      </button>
      {open ? (
        <table className="w-full border-t border-border text-xs">
          <thead className="text-muted-foreground">
            <tr>
              <th className="px-4 py-2 text-left">{t('colActivity')}</th>
              <th className="px-4 py-2 text-left">{t('colModel')}</th>
              <th className="px-4 py-2 text-right">{t('colCost')}</th>
              <th className="px-4 py-2 text-right">{t('colCalls')}</th>
              <th className="px-4 py-2 text-right">{t('colTokens')}</th>
            </tr>
          </thead>
          <tbody>
            {d.activities.map((a, i) => (
              <tr key={`${a.source ?? 'legacy'}-${a.model}-${i}`} className="border-t border-border/50">
                <td className="px-4 py-2">{t(a.source ? (SOURCE_LABEL_KEY[a.source as LlmSource] ?? 'sourceLegacy') : 'sourceLegacy')}</td>
                <td className="px-4 py-2">{a.model}</td>
                <td className="px-4 py-2 text-right">{formatUsd(a.costUsd)}</td>
                <td className="px-4 py-2 text-right">{a.calls}</td>
                <td className="px-4 py-2 text-right">
                  {a.inTokens.toLocaleString('pl-PL')} / {a.outTokens.toLocaleString('pl-PL')}
                  {a.cachedTokens > 0 ? ` (cache ${a.cachedTokens.toLocaleString('pl-PL')})` : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </li>
  );
}
