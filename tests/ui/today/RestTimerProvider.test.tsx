import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { RestTimerProvider, useRestTimer, ALARM_VISIBLE_MS } from '@/ui/today/RestTimerProvider';

// A mutable holder so individual tests can swap in a controllable (deferred) acquireWakeLock.
const acquireControl = vi.hoisted(() => ({
  impl: async (): Promise<{ release: () => Promise<void> }> => ({ release: vi.fn(async () => {}) }),
}));

vi.mock('@/ui/today/restTimerEffects', () => ({
  createAudioContext: vi.fn(() => ({})),
  unlockAudio: vi.fn(),
  playBeepPattern: vi.fn(),
  vibrateOnce: vi.fn(),
  acquireWakeLock: vi.fn(() => acquireControl.impl()),
  releaseWakeLock: vi.fn(async () => {}),
}));

import * as effects from '@/ui/today/restTimerEffects';

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <NextIntlClientProvider locale="pl" messages={{ Today: { restTimerDone: 'Koniec przerwy' } }}>
    <RestTimerProvider>{children}</RestTimerProvider>
  </NextIntlClientProvider>
);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  acquireControl.impl = async () => ({ release: vi.fn(async () => {}) });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('useRestTimer', () => {
  it('counts down each second while running', () => {
    const { result } = renderHook(() => useRestTimer(), { wrapper });
    act(() => result.current.start('0:0', 'Dead Hang', 3));
    expect(result.current.active?.phase).toBe('running');
    expect(result.current.active?.remainingSec).toBe(3);
    act(() => vi.advanceTimersByTime(1000));
    expect(result.current.active?.remainingSec).toBe(2);
  });

  it('fires the alarm at zero: beep + vibrate + done phase + overlay', () => {
    const { result } = renderHook(() => useRestTimer(), { wrapper });
    act(() => result.current.start('0:0', 'Dead Hang', 3));
    act(() => vi.advanceTimersByTime(3000));
    expect(result.current.active?.phase).toBe('done');
    expect(effects.playBeepPattern).toHaveBeenCalledTimes(1);
    expect(effects.vibrateOnce).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toHaveTextContent('Koniec przerwy');
    expect(screen.getByRole('alert')).toHaveTextContent('Dead Hang');
  });

  it('auto-dismisses the alarm after ALARM_VISIBLE_MS', () => {
    const { result } = renderHook(() => useRestTimer(), { wrapper });
    act(() => result.current.start('0:0', 'X', 1));
    act(() => vi.advanceTimersByTime(1000)); // reaches zero, fires
    expect(result.current.active?.phase).toBe('done');
    act(() => vi.advanceTimersByTime(ALARM_VISIBLE_MS));
    expect(result.current.active).toBeNull();
  });

  it('cancel stops a running timer with no alarm', () => {
    const { result } = renderHook(() => useRestTimer(), { wrapper });
    act(() => result.current.start('0:0', 'X', 10));
    act(() => result.current.cancel());
    expect(result.current.active).toBeNull();
    act(() => vi.advanceTimersByTime(20000));
    expect(effects.playBeepPattern).not.toHaveBeenCalled();
  });

  it('starting a second timer replaces the first (one at a time)', () => {
    const { result } = renderHook(() => useRestTimer(), { wrapper });
    act(() => result.current.start('a', 'A', 10));
    act(() => result.current.start('b', 'B', 5));
    expect(result.current.active?.exerciseKey).toBe('b');
    expect(result.current.active?.remainingSec).toBe(5);
    // The first timer's countdown must not also be running.
    act(() => vi.advanceTimersByTime(5000));
    expect(result.current.active?.phase).toBe('done');
    expect(effects.playBeepPattern).toHaveBeenCalledTimes(1);
  });

  // Wall-clock derivation: a throttled/background tab fires the interval late. A late tick must
  // CATCH UP to true elapsed wall-clock time (large jump down), not undercount by a fixed −1.
  it('catches up on a late tick instead of undercounting by one', () => {
    const { result } = renderHook(() => useRestTimer(), { wrapper });
    const t0 = Date.now();
    act(() => result.current.start('0:0', 'X', 60));
    // The tab was throttled ~10s; the next interval tick fires late. Pin Date.now to the true
    // wall-clock time the tick observes (sinon would otherwise replay it at its scheduled callAt).
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0 + 10_000);
    act(() => vi.advanceTimersByTime(1000)); // one late tick
    // Wall-clock: 60 - 10 = 50 remaining, NOT 59 (a fixed −1 decrement).
    expect(result.current.active?.remainingSec).toBe(50);
    nowSpy.mockRestore();
  });

  it('fires the alarm immediately when the tab slept past the end', () => {
    const { result } = renderHook(() => useRestTimer(), { wrapper });
    const t0 = Date.now();
    act(() => result.current.start('0:0', 'X', 60));
    // Tab slept well past the 60s end; the first tick after wake observes remaining 0.
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0 + 65_000);
    act(() => vi.advanceTimersByTime(1000));
    expect(result.current.active?.phase).toBe('done');
    expect(effects.playBeepPattern).toHaveBeenCalledTimes(1);
    nowSpy.mockRestore();
  });

  it('releases a wake lock that resolves after the provider unmounts (no leak)', async () => {
    let resolveAcquire: (s: { release: () => Promise<void> }) => void = () => {};
    const acquire = new Promise<{ release: () => Promise<void> }>((r) => {
      resolveAcquire = r;
    });
    acquireControl.impl = () => acquire;
    const sentinel = { release: vi.fn(async () => {}) };

    const { result, unmount } = renderHook(() => useRestTimer(), { wrapper });
    act(() => result.current.start('0:0', 'X', 60));
    // The provider (TodayClient) unmounts while acquireWakeLock() is still pending.
    unmount();
    // The lock resolves only now, after unmount.
    await act(async () => {
      resolveAcquire(sentinel);
    });

    // The late-resolving acquire must release itself, not assign to the orphaned ref.
    expect(effects.releaseWakeLock).toHaveBeenCalledWith(sentinel);
  });
});
