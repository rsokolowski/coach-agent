'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { CalendarCheck, CalendarDays, ChartColumn, MessageCircle } from 'lucide-react';
import { cn } from '@/lib/utils';

// Workbook and KB stay reachable by URL (/workbook, /kb) but are deliberately not
// tabs — they're internal coach artifacts, not daily-use views.
const tabs = [
  { href: '/today', key: 'today' as const, Icon: CalendarCheck },
  { href: '/plan', key: 'plan' as const, Icon: CalendarDays },
  { href: '/charts', key: 'charts' as const, Icon: ChartColumn },
  { href: '/chat', key: 'chat' as const, Icon: MessageCircle },
];

export function BottomNav({ unreadProactive = 0 }: { unreadProactive?: number }) {
  const pathname = usePathname();
  const t = useTranslations('Nav');
  return (
    <nav className="fixed bottom-0 inset-x-0 border-t border-neutral-800 bg-neutral-950/95 backdrop-blur">
      <ul className="grid grid-cols-4 max-w-2xl mx-auto">
        {tabs.map((tab) => {
          const active = pathname === tab.href || pathname.startsWith(tab.href + '/');
          const showBadge = tab.key === 'chat' && unreadProactive > 0;
          return (
            <li key={tab.key}>
              <Link
                href={tab.href}
                className={cn(
                  'flex flex-col items-center justify-center gap-0.5 py-2 text-[10px]',
                  active ? 'text-sky-300 font-semibold' : 'text-neutral-400',
                )}
              >
                <span className="relative">
                  <tab.Icon className="size-5" aria-hidden />
                  {showBadge && (
                    <span
                      className="absolute -top-1.5 left-full -translate-x-1.5 inline-flex items-center justify-center min-w-4 h-4 rounded-full bg-sky-500 text-[9px] font-semibold text-white px-1"
                      aria-label={t('unreadLabel')}
                    >
                      {unreadProactive > 9 ? '9+' : unreadProactive}
                    </span>
                  )}
                </span>
                {t(tab.key)}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
