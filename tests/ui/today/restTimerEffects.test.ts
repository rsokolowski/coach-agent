import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  createAudioContext,
  unlockAudio,
  playBeepPattern,
  vibrateOnce,
  acquireWakeLock,
  releaseWakeLock,
} from '@/ui/today/restTimerEffects';

// A minimal mock AudioContext recording oscillator/gain creation.
class MockOsc {
  frequency = { value: 0 };
  type = '';
  connect = vi.fn(() => ({ connect: vi.fn() }));
  start = vi.fn();
  stop = vi.fn();
}
class MockGain {
  gain = {
    value: 0,
    setValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
  };
  connect = vi.fn(() => ({ connect: vi.fn() }));
}
class MockAudioContext {
  state = 'running';
  currentTime = 0;
  destination = {};
  resume = vi.fn();
  createOscillator = vi.fn(() => new MockOsc());
  createGain = vi.fn(() => new MockGain());
}

const orig: Record<string, unknown> = {};
beforeEach(() => {
  orig.AudioContext = (window as unknown as Record<string, unknown>).AudioContext;
  orig.vibrate = (navigator as unknown as Record<string, unknown>).vibrate;
  orig.wakeLock = (navigator as unknown as Record<string, unknown>).wakeLock;
});
afterEach(() => {
  (window as unknown as Record<string, unknown>).AudioContext = orig.AudioContext;
  (navigator as unknown as Record<string, unknown>).vibrate = orig.vibrate;
  (navigator as unknown as Record<string, unknown>).wakeLock = orig.wakeLock;
  vi.restoreAllMocks();
});

describe('restTimerEffects', () => {
  it('createAudioContext returns null when unsupported', () => {
    (window as unknown as Record<string, unknown>).AudioContext = undefined;
    expect(createAudioContext()).toBeNull();
  });

  it('createAudioContext constructs when supported', () => {
    (window as unknown as Record<string, unknown>).AudioContext = MockAudioContext;
    expect(createAudioContext()).toBeInstanceOf(MockAudioContext);
  });

  it('playBeepPattern creates three oscillators on a live context', () => {
    const ctx = new MockAudioContext();
    playBeepPattern(ctx as unknown as AudioContext);
    expect(ctx.createOscillator).toHaveBeenCalledTimes(3);
  });

  it('playBeepPattern is a no-op on null', () => {
    expect(() => playBeepPattern(null)).not.toThrow();
  });

  it('unlockAudio resumes a suspended context and plays a silent blip', () => {
    const ctx = new MockAudioContext();
    ctx.state = 'suspended';
    unlockAudio(ctx as unknown as AudioContext);
    expect(ctx.resume).toHaveBeenCalled();
    expect(ctx.createOscillator).toHaveBeenCalledTimes(1);
  });

  it('vibrateOnce calls navigator.vibrate when present', () => {
    const spy = vi.fn();
    (navigator as unknown as Record<string, unknown>).vibrate = spy;
    vibrateOnce();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('vibrateOnce is a no-op when unsupported', () => {
    (navigator as unknown as Record<string, unknown>).vibrate = undefined;
    expect(() => vibrateOnce()).not.toThrow();
  });

  it('acquireWakeLock requests a screen lock and returns the sentinel', async () => {
    const sentinel = { release: vi.fn() };
    const request = vi.fn(async () => sentinel);
    (navigator as unknown as Record<string, unknown>).wakeLock = { request };
    const got = await acquireWakeLock();
    expect(request).toHaveBeenCalledWith('screen');
    expect(got).toBe(sentinel);
  });

  it('acquireWakeLock returns null when unsupported', async () => {
    (navigator as unknown as Record<string, unknown>).wakeLock = undefined;
    expect(await acquireWakeLock()).toBeNull();
  });

  it('releaseWakeLock calls release and tolerates null', async () => {
    const sentinel = { release: vi.fn(async () => {}) };
    await releaseWakeLock(sentinel);
    expect(sentinel.release).toHaveBeenCalled();
    await expect(releaseWakeLock(null)).resolves.toBeUndefined();
  });
});
