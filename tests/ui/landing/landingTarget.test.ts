import { describe, it, expect } from 'vitest';
import { landingTarget } from '@/ui/landing/landingTarget';

describe('landingTarget', () => {
  it('no active goal → /chat (onboarding)', () => {
    expect(landingTarget({ hasGoal: false, todayItemStatus: null })).toBe('/chat');
    expect(landingTarget({ hasGoal: false, todayItemStatus: 'planned' })).toBe('/chat');
  });

  it('goal + today still planned → /today', () => {
    expect(landingTarget({ hasGoal: true, todayItemStatus: 'planned' })).toBe('/today');
  });

  it('goal + today done/skipped/absent → /chat', () => {
    expect(landingTarget({ hasGoal: true, todayItemStatus: 'done' })).toBe('/chat');
    expect(landingTarget({ hasGoal: true, todayItemStatus: 'skipped' })).toBe('/chat');
    expect(landingTarget({ hasGoal: true, todayItemStatus: null })).toBe('/chat');
  });
});
