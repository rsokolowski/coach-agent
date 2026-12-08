import { it, expect } from 'vitest';
import { isMobileUA } from '@/lib/isMobile';

const cases: [string, number, boolean][] = [
  ['Mozilla/5.0 (Linux; Android 14; Pixel 8) ... Chrome/124 Mobile Safari/537.36', 5, true],
  ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) ... Mobile/15E', 5, true],
  ['Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) ... Mobile/15E', 5, true],
  ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ... Safari/605', 5, true],   // iPadOS desktop-mode: touch points > 1
  ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ... Chrome/124 Safari/537', 0, false], // real desktop
  ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) ... Chrome/124 Safari/537', 0, false],
];

it.each(cases)('isMobileUA(%s, maxTouchPoints=%i) === %s', (ua, mtp, expected) => {
  expect(isMobileUA(ua, mtp)).toBe(expected);
});
