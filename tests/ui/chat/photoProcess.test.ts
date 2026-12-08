import { describe, it, expect } from 'vitest';
import { fitWithin } from '@/ui/chat/photoProcess';

describe('fitWithin', () => {
  it('keeps small images unchanged', () => {
    expect(fitWithin(800, 600, 1536)).toEqual({ width: 800, height: 600 });
  });

  it('scales the longest edge down to maxEdge, preserving aspect', () => {
    expect(fitWithin(4032, 3024, 1536)).toEqual({ width: 1536, height: 1152 });
    expect(fitWithin(3024, 4032, 1536)).toEqual({ width: 1152, height: 1536 });
  });

  it('never returns zero for extreme aspect ratios', () => {
    expect(fitWithin(10000, 2, 1536).height).toBeGreaterThanOrEqual(1);
  });
});
