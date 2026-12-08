import { describe, it, expect, vi, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import { ServiceWorkerRegister } from '@/ui/pwa/ServiceWorkerRegister';

function setServiceWorker(value: unknown) {
  Object.defineProperty(window.navigator, 'serviceWorker', { value, configurable: true });
}

afterEach(() => {
  // Drop the stub so the `'serviceWorker' in navigator` guard test starts from a clean slate.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  delete (window.navigator as any).serviceWorker;
  vi.restoreAllMocks();
});

describe('ServiceWorkerRegister', () => {
  it('registers /sw.js on mount when the API is available', () => {
    const register = vi.fn().mockResolvedValue({});
    setServiceWorker({ register });
    render(<ServiceWorkerRegister />);
    expect(register).toHaveBeenCalledWith('/sw.js');
  });

  it('swallows registration failures without crashing', () => {
    const register = vi.fn().mockRejectedValue(new Error('blocked'));
    setServiceWorker({ register });
    expect(() => render(<ServiceWorkerRegister />)).not.toThrow();
    expect(register).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the browser has no service worker support', () => {
    // No serviceWorker on navigator (cleaned up in afterEach) → the guard short-circuits.
    expect(() => render(<ServiceWorkerRegister />)).not.toThrow();
  });
});
