'use client';

import Link from 'next/link';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useTranslations } from 'next-intl';

export function KbFileView({
  relPath,
  description,
  content,
}: {
  relPath: string;
  description: string;
  content: string;
}) {
  const t = useTranslations('Kb');
  return (
    <section className="flex flex-col gap-3">
      <Link href="/kb" className="text-sm text-sky-300">
        {t('back')}
      </Link>
      <h1 className="font-mono text-lg text-neutral-100">{relPath}</h1>
      <p className="text-sm text-neutral-400">{description}</p>
      <article className="prose prose-invert max-w-none">
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
      </article>
    </section>
  );
}
