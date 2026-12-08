// Browser-API effects for the rest timer. All feature-detected and SSR-safe so the timer
// degrades to a silent no-op when an API is missing (and never throws in jsdom). No React
// here on purpose: keeps the provider clean and these unit-testable.

export type WakeLockSentinelLike = { release: () => Promise<void> } | null;

type AudioCtor = typeof AudioContext;

function audioCtor(): AudioCtor | undefined {
  if (typeof window === 'undefined') return undefined;
  const w = window as unknown as { AudioContext?: AudioCtor; webkitAudioContext?: AudioCtor };
  return w.AudioContext ?? w.webkitAudioContext;
}

export function createAudioContext(): AudioContext | null {
  const Ctor = audioCtor();
  if (!Ctor) return null;
  try {
    return new Ctor();
  } catch {
    return null;
  }
}

// Play an inaudible blip to satisfy mobile autoplay policy. MUST run inside the user
// gesture (the start tap) so the later end-of-rest beep is allowed to sound.
export function unlockAudio(ctx: AudioContext | null): void {
  if (!ctx) return;
  try {
    if (ctx.state === 'suspended') void ctx.resume();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    gain.gain.value = 0;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.01);
  } catch {
    // ignore — audio just won't play
  }
}

// A short three-beep pattern (~0.75s total), comfortably inside the 2s alarm window.
const BEEP_FREQ_HZ = 880;
const BEEP_COUNT = 3;
const BEEP_DUR_S = 0.15;
const BEEP_GAP_S = 0.1;

export function playBeepPattern(ctx: AudioContext | null): void {
  if (!ctx) return;
  try {
    if (ctx.state === 'suspended') void ctx.resume();
    const start = ctx.currentTime;
    for (let i = 0; i < BEEP_COUNT; i++) {
      const t0 = start + i * (BEEP_DUR_S + BEEP_GAP_S);
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = BEEP_FREQ_HZ;
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(0.3, t0 + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + BEEP_DUR_S);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + BEEP_DUR_S);
    }
  } catch {
    // ignore
  }
}

// Single vibration pulse. Android only; iOS Safari has no Vibration API (silent no-op).
const VIBRATE_MS = 250;

export function vibrateOnce(): void {
  if (typeof navigator === 'undefined') return;
  const vibrate = (navigator as Navigator & { vibrate?: (pattern: number | number[]) => boolean }).vibrate;
  if (typeof vibrate !== 'function') return;
  try {
    // Pass a single-element array: with lib "dom.iterable" the resolved param type is
    // Iterable<number>, which a bare number is not. [ms] is the canonical one-pulse form.
    vibrate.call(navigator, [VIBRATE_MS]);
  } catch {
    // ignore
  }
}

type WakeLockApi = { request: (type: 'screen') => Promise<WakeLockSentinelLike> };

export async function acquireWakeLock(): Promise<WakeLockSentinelLike> {
  if (typeof navigator === 'undefined') return null;
  const wl = (navigator as Navigator & { wakeLock?: WakeLockApi }).wakeLock;
  if (!wl?.request) return null;
  try {
    return await wl.request('screen');
  } catch {
    return null;
  }
}

export async function releaseWakeLock(sentinel: WakeLockSentinelLike): Promise<void> {
  if (!sentinel) return;
  try {
    await sentinel.release();
  } catch {
    // ignore
  }
}
