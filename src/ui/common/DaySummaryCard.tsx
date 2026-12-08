'use client';

import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

// The amber trainer-commentary card, shared by /today (md) and the plan-day drawer (sm).
export function DaySummaryCard({
  title,
  content,
  size = 'md',
}: {
  title: string;
  content: string;
  size?: 'sm' | 'md';
}) {
  const sm = size === 'sm';
  return (
    <article
      className={`rounded-lg border border-amber-500/30 bg-amber-500/5 flex flex-col gap-1 ${sm ? 'p-2' : 'p-3'}`}
    >
      <p
        className={`uppercase tracking-wider text-amber-300 ${sm ? 'text-[10px]' : 'text-xs'}`}
      >
        {title}
      </p>
      <div
        className={`text-neutral-200 whitespace-pre-wrap flex flex-col gap-2 [&_ol]:list-decimal [&_ul]:list-disc [&_ol]:pl-5 [&_ul]:pl-5 [&_a]:underline [&_a]:text-sky-300 ${sm ? 'text-xs' : 'text-sm'}`}
      >
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{content}</ReactMarkdown>
      </div>
    </article>
  );
}
