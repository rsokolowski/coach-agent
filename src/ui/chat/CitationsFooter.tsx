'use client';

import { useTranslations } from 'next-intl';
import type { Citation } from '@/server/agent/types';

function fallbackTitle(uri: string): string {
  try {
    const u = new URL(uri);
    return u.hostname + u.pathname;
  } catch {
    return uri;
  }
}

export function CitationsFooter({ citations }: { citations: Citation[] }) {
  const t = useTranslations('Chat');
  if (citations.length === 0) return null;
  return (
    <div className="mt-2 border-t border-neutral-800 pt-2">
      <p className="text-xs text-neutral-500 mb-1">{t('sources')}:</p>
      <ol className="flex flex-wrap gap-x-3 gap-y-1 list-none">
        {citations.map((c, i) => (
          <li key={c.uri}>
            <a
              href={c.uri}
              target="_blank"
              rel="noreferrer"
              className="text-xs text-sky-400 hover:underline"
            >
              [{i + 1}] {c.title ?? fallbackTitle(c.uri)}
            </a>
          </li>
        ))}
      </ol>
    </div>
  );
}
