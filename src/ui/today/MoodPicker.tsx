'use client';

import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';

export type Mood = 'great' | 'good' | 'meh' | 'bad';

const OPTIONS: { value: Mood; emoji: string; key: 'moodGreat' | 'moodOk' | 'moodBad' }[] = [
  { value: 'great', emoji: '😀', key: 'moodGreat' },
  { value: 'good', emoji: '🙂', key: 'moodOk' },
  { value: 'meh', emoji: '😕', key: 'moodOk' },
  { value: 'bad', emoji: '😞', key: 'moodBad' },
];

// Shared with read-only views (SessionReadonly) so the felt emoji can't drift
// from the picker.
export const MOOD_EMOJI: Record<Mood, string> = Object.fromEntries(
  OPTIONS.map((o) => [o.value, o.emoji]),
) as Record<Mood, string>;

export function MoodPicker({
  value,
  onChange,
}: {
  value: Mood | undefined;
  onChange: (m: Mood) => void;
}) {
  const t = useTranslations('Today');
  return (
    <div className="flex items-center gap-2">
      <span className="text-sm text-neutral-400">{t('mood')}</span>
      {OPTIONS.map((o) => (
        <button
          key={o.value}
          type="button"
          onClick={() => onChange(o.value)}
          className={cn(
            'text-2xl rounded-md px-2 py-1 transition-colors',
            value === o.value ? 'bg-sky-500/20 ring-1 ring-sky-400' : 'hover:bg-neutral-800',
          )}
          aria-label={t(o.key)}
          aria-pressed={value === o.value}
        >
          {o.emoji}
        </button>
      ))}
    </div>
  );
}
