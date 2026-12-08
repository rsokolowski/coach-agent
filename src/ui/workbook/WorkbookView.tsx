'use client';

import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useTranslations } from 'next-intl';
import { formatUserDateTime } from '@/lib/format';

export function WorkbookView({
  markdown,
  updatedAt,
}: {
  markdown: string;
  updatedAt: Date | null;
}) {
  const t = useTranslations('Workbook');
  if (!markdown.trim()) {
    return <p className="text-neutral-500">{t('empty')}</p>;
  }
  return (
    <article className="prose prose-invert max-w-none">
      {updatedAt && (
        <p className="text-xs text-neutral-500 not-prose">
          {t('updatedAt')}: {formatUserDateTime(updatedAt)}
        </p>
      )}
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{markdown}</ReactMarkdown>
    </article>
  );
}
