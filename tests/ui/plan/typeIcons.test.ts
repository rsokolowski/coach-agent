import { describe, it, expect } from 'vitest';
import { Dumbbell, StretchHorizontal, HeartPulse, Moon, Sparkles, CirclePlus, CircleHelp } from 'lucide-react';
import { iconForType, allKnownTypes } from '@/ui/plan/typeIcons';

describe('iconForType', () => {
  it('returns Dumbbell for work', () => {
    expect(iconForType('work').Icon).toBe(Dumbbell);
  });
  it('returns StretchHorizontal for mobility', () => {
    expect(iconForType('mobility').Icon).toBe(StretchHorizontal);
  });
  it('returns HeartPulse for cardio', () => {
    expect(iconForType('cardio').Icon).toBe(HeartPulse);
  });
  it('returns Moon for rest', () => {
    expect(iconForType('rest').Icon).toBe(Moon);
  });
  it('returns Sparkles for close_day', () => {
    expect(iconForType('close_day').Icon).toBe(Sparkles);
  });
  it('returns CirclePlus for custom', () => {
    expect(iconForType('custom').Icon).toBe(CirclePlus);
  });
  it('falls back to CircleHelp for unknown types', () => {
    expect(iconForType('totally-bogus').Icon).toBe(CircleHelp);
  });
  it('exposes the canonical type list', () => {
    expect(allKnownTypes).toEqual(['work', 'mobility', 'cardio', 'rest', 'close_day', 'custom']);
  });
});
