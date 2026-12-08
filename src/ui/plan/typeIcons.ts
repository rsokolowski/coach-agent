import {
  CircleHelp,
  CirclePlus,
  Dumbbell,
  HeartPulse,
  Moon,
  Sparkles,
  StretchHorizontal,
  type LucideIcon,
} from 'lucide-react';

export type PlanItemType = 'work' | 'mobility' | 'cardio' | 'rest' | 'close_day' | 'custom';

export const allKnownTypes: PlanItemType[] = [
  'work',
  'mobility',
  'cardio',
  'rest',
  'close_day',
  'custom',
];

export type TypeIcon = { Icon: LucideIcon; colorClass: string };

const TABLE: Record<PlanItemType, TypeIcon> = {
  work: { Icon: Dumbbell, colorClass: 'text-slate-300' },
  mobility: { Icon: StretchHorizontal, colorClass: 'text-teal-300' },
  cardio: { Icon: HeartPulse, colorClass: 'text-rose-300' },
  rest: { Icon: Moon, colorClass: 'text-indigo-300' },
  close_day: { Icon: Sparkles, colorClass: 'text-amber-300' },
  custom: { Icon: CirclePlus, colorClass: 'text-neutral-400' },
};

const FALLBACK: TypeIcon = { Icon: CircleHelp, colorClass: 'text-neutral-500' };

export function iconForType(t: string): TypeIcon {
  return (TABLE as Record<string, TypeIcon>)[t] ?? FALLBACK;
}
