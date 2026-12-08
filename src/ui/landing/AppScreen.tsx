import type { ReactNode } from 'react';
import { getTranslations } from 'next-intl/server';
import { PhoneFrame } from './PhoneFrame';

// Wraps a recreated screen in app chrome (top bar + bottom nav) so it reads as a real
// app screen rather than a floating fragment. `activeTab` indexes the real bottom-nav
// tabs [Dziś, Plan, Wykresy, Czat]; the top-bar title is that tab's label.
export async function AppScreen({
  activeTab,
  children,
  className,
}: {
  activeTab: number;
  children: ReactNode;
  className?: string;
}) {
  const t = await getTranslations('Nav');
  const tabs = [t('today'), t('plan'), t('charts'), t('chat')];
  return (
    <PhoneFrame className={className}>
      <div className="flex h-full flex-col">
        <div className="flex items-center justify-between border-b border-[#2a2440] px-3.5 py-2.5">
          <span className="text-[11px] font-semibold text-[#e9e7f0]">{tabs[activeTab]}</span>
          <span className="size-1.5 rounded-full bg-[#8b5cf6]" />
        </div>
        <div className="flex flex-1 flex-col gap-2 overflow-hidden p-3">{children}</div>
        <nav className="grid grid-cols-4 border-t border-[#2a2440] py-2">
          {tabs.map((tab, i) => (
            <span
              key={tab}
              className={`text-center text-[8px] font-medium ${i === activeTab ? 'text-[#a78bfa]' : 'text-[#6f6890]'}`}
            >
              {tab}
            </span>
          ))}
        </nav>
      </div>
    </PhoneFrame>
  );
}
