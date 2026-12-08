/** Pure, testable UA check. iPadOS in desktop mode reports a Macintosh UA with maxTouchPoints > 1. */
export function isMobileUA(ua: string, maxTouchPoints: number): boolean {
  if (/android|iphone|ipod|ipad/i.test(ua)) return true;
  if (/macintosh/i.test(ua) && maxTouchPoints > 1) return true; // iPadOS desktop mode
  return false;
}

/** Browser-side convenience. Guarded for SSR — callers must already be client-only. */
export function isMobile(): boolean {
  if (typeof navigator === 'undefined') return false;
  return isMobileUA(navigator.userAgent, navigator.maxTouchPoints ?? 0);
}
