# Rest Timer on /today — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a one-tap, hands-free rest timer to each `/today` exercise that has a `rest_sec`, signalling the end of the break with a beep + full-screen flash + single vibration.

**Architecture:** A single `RestTimerProvider` context (mounted once in `TodayClient`) owns the one active timer's state machine, the `AudioContext`, the screen wake lock, and renders the single full-screen `RestAlarmOverlay`. A thin per-exercise `RestTimerButton` in `SessionLogger` reads/calls that context. All browser APIs live in a framework-free, feature-detected `restTimerEffects` helper module.

**Tech Stack:** Next.js 16 / React 19 client components, next-intl (`Today` namespace), Tailwind v4, lucide-react icons, Web Audio API, Screen Wake Lock API, Vibration API. Tests: Vitest 4 + Testing Library + jsdom.

## Global Constraints

- TypeScript strict, `noUncheckedIndexedAccess` on. No `any` leaks; type external browser APIs with narrow structural types.
- Every new UI file is a client component: first line `'use client';`.
- Polish UI strings live ONLY in `messages/pl.json` under the `Today` namespace; consume via `useTranslations('Today')`. No hardcoded Polish in components.
- Imports use the `@/` alias (→ `src/`).
- No emoji in code or commits. Comments only where the *why* isn't obvious.
- All browser-API access is feature-detected and SSR-safe (`typeof window/navigator/document` guards) so it degrades to a silent no-op when unsupported and never throws in jsdom.
- Tests: `globals: false` — import `{ describe, it, expect, vi, beforeEach, afterEach }` from `vitest` explicitly. jsdom env. Mock at the module boundary (`vi.mock('@/ui/today/restTimerEffects', ...)`). No real browser APIs, network, or DB.
- New accessible controls are plain `<button>` elements with `aria-label` (no Base UI hidden-input gotcha).
- Run a single test file with: `pnpm exec vitest run <path>`.

---

### Task 1: `restTimerEffects` — browser-API helpers

Framework-free module wrapping Web Audio, Wake Lock, and Vibration. Every export is feature-detected and SSR-safe. This isolates all the messy browser APIs from React so the provider stays clean and these are unit-testable with mocks.

**Files:**
- Create: `src/ui/today/restTimerEffects.ts`
- Test: `tests/ui/today/restTimerEffects.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `type WakeLockSentinelLike = { release: () => Promise<void> } | null`
  - `createAudioContext(): AudioContext | null`
  - `unlockAudio(ctx: AudioContext | null): void`
  - `playBeepPattern(ctx: AudioContext | null): void`
  - `vibrateOnce(): void`
  - `acquireWakeLock(): Promise<WakeLockSentinelLike>`
  - `releaseWakeLock(sentinel: WakeLockSentinelLike): Promise<void>`

- [ ] **Step 1: Write the failing test**

Create `tests/ui/today/restTimerEffects.test.ts`:

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/ui/today/restTimerEffects.test.ts`
Expected: FAIL — cannot resolve `@/ui/today/restTimerEffects`.

- [ ] **Step 3: Write minimal implementation**

Create `src/ui/today/restTimerEffects.ts`:

```ts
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
    vibrate.call(navigator, VIBRATE_MS);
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run tests/ui/today/restTimerEffects.test.ts`
Expected: PASS (10 tests).

- [ ] **Step 5: Commit**

```bash
git add src/ui/today/restTimerEffects.ts tests/ui/today/restTimerEffects.test.ts
git commit -m "feat: rest-timer browser-effects helpers (audio/wake-lock/vibrate)"
```

---

### Task 2: `RestTimerProvider` + `RestAlarmOverlay`

The single owner of the active timer: state machine (`idle → running → done → idle`), `AudioContext`, wake lock, and the full-screen overlay. The context default is a no-op so consumers render safely outside a provider (used by tests and standalone `SessionLogger` renders).

**Files:**
- Create: `src/ui/today/RestAlarmOverlay.tsx`
- Create: `src/ui/today/RestTimerProvider.tsx`
- Test: `tests/ui/today/RestTimerProvider.test.tsx`
- Modify: `messages/pl.json` (add `restTimerDone` to the `Today` namespace, after `"restLabel"` at line 280)

**Interfaces:**
- Consumes (from Task 1): `createAudioContext`, `unlockAudio`, `playBeepPattern`, `vibrateOnce`, `acquireWakeLock`, `releaseWakeLock`, `WakeLockSentinelLike`.
- Produces:
  - `ALARM_VISIBLE_MS: number` (= 2000)
  - `type ActiveTimer = { exerciseKey: string; exerciseName: string; phase: 'idle' | 'running' | 'done'; remainingSec: number }`
  - `RestTimerProvider({ children }: { children: React.ReactNode })`
  - `useRestTimer(): { active: ActiveTimer | null; start: (exerciseKey: string, exerciseName: string, totalSec: number) => void; cancel: () => void }`
  - `RestAlarmOverlay({ exerciseName, onDismiss }: { exerciseName: string; onDismiss: () => void })`

- [ ] **Step 1: Add the `restTimerDone` i18n key**

In `messages/pl.json`, in the `Today` namespace immediately after the line `"restLabel": "przerwa",` (line 280), add:

```json
    "restTimerDone": "Koniec przerwy — czas na kolejny set",
```

(Ensure the preceding `"restLabel"` line ends with a comma.)

- [ ] **Step 2: Write the failing test**

Create `tests/ui/today/RestTimerProvider.test.tsx`:

```tsx
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { RestTimerProvider, useRestTimer, ALARM_VISIBLE_MS } from '@/ui/today/RestTimerProvider';

vi.mock('@/ui/today/restTimerEffects', () => ({
  createAudioContext: vi.fn(() => ({})),
  unlockAudio: vi.fn(),
  playBeepPattern: vi.fn(),
  vibrateOnce: vi.fn(),
  acquireWakeLock: vi.fn(async () => ({ release: vi.fn(async () => {}) })),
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
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm exec vitest run tests/ui/today/RestTimerProvider.test.tsx`
Expected: FAIL — cannot resolve `@/ui/today/RestTimerProvider`.

- [ ] **Step 4: Write the overlay**

Create `src/ui/today/RestAlarmOverlay.tsx`:

```tsx
'use client';

import { useTranslations } from 'next-intl';

// Full-viewport flash shown when a rest finishes. Fire-and-forget: the provider
// auto-dismisses it after ALARM_VISIBLE_MS; tapping anywhere dismisses early. role=alert so
// it's announced to assistive tech; the pulsing is decorative.
export function RestAlarmOverlay({
  exerciseName,
  onDismiss,
}: {
  exerciseName: string;
  onDismiss: () => void;
}) {
  const t = useTranslations('Today');
  return (
    <div
      role="alert"
      aria-live="assertive"
      onClick={onDismiss}
      className="fixed inset-0 z-50 flex cursor-pointer flex-col items-center justify-center gap-2 bg-sky-500/85 px-6 text-center text-white animate-pulse"
    >
      <p className="text-3xl font-bold">{t('restTimerDone')}</p>
      <p className="text-lg opacity-90">{exerciseName}</p>
    </div>
  );
}
```

- [ ] **Step 5: Write the provider**

Create `src/ui/today/RestTimerProvider.tsx`:

```tsx
'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  acquireWakeLock,
  createAudioContext,
  playBeepPattern,
  releaseWakeLock,
  unlockAudio,
  vibrateOnce,
  type WakeLockSentinelLike,
} from './restTimerEffects';
import { RestAlarmOverlay } from './RestAlarmOverlay';

// How long the full-screen end-of-rest flash stays up before auto-dismissing.
export const ALARM_VISIBLE_MS = 2000;

export type ActiveTimer = {
  exerciseKey: string;
  exerciseName: string;
  phase: 'idle' | 'running' | 'done';
  remainingSec: number;
};

type RestTimerContextValue = {
  active: ActiveTimer | null;
  start: (exerciseKey: string, exerciseName: string, totalSec: number) => void;
  cancel: () => void;
};

const noop = () => {};
const RestTimerContext = createContext<RestTimerContextValue>({
  active: null,
  start: noop,
  cancel: noop,
});

export function useRestTimer(): RestTimerContextValue {
  return useContext(RestTimerContext);
}

export function RestTimerProvider({ children }: { children: React.ReactNode }) {
  const [active, setActive] = useState<ActiveTimer | null>(null);

  // Imperative handles in refs: callbacks stay stable and cleanup is reliable.
  const intervalRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const dismissRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const audioRef = useRef<AudioContext | null>(null);
  const wakeRef = useRef<WakeLockSentinelLike>(null);
  const remainingRef = useRef(0);
  // Bumped on every run boundary so an async wake-lock that resolves late for a stale run
  // releases itself instead of leaking.
  const epochRef = useRef(0);

  const clearTimers = useCallback(() => {
    clearInterval(intervalRef.current);
    clearTimeout(dismissRef.current);
    intervalRef.current = undefined;
    dismissRef.current = undefined;
  }, []);

  const dropWakeLock = useCallback(() => {
    void releaseWakeLock(wakeRef.current);
    wakeRef.current = null;
  }, []);

  // Cancel a running timer or dismiss the finished-alarm overlay — same cleanup either way.
  const reset = useCallback(() => {
    clearTimers();
    epochRef.current += 1;
    dropWakeLock();
    setActive(null);
  }, [clearTimers, dropWakeLock]);

  const fire = useCallback(
    (exerciseKey: string, exerciseName: string) => {
      clearInterval(intervalRef.current);
      intervalRef.current = undefined;
      playBeepPattern(audioRef.current);
      vibrateOnce();
      setActive({ exerciseKey, exerciseName, phase: 'done', remainingSec: 0 });
      // Keep the wake lock through the flash so the screen can't lock mid-signal; reset()
      // releases it on auto-dismiss.
      dismissRef.current = setTimeout(reset, ALARM_VISIBLE_MS);
    },
    [reset],
  );

  const start = useCallback(
    (exerciseKey: string, exerciseName: string, totalSec: number) => {
      clearTimers();
      dropWakeLock();
      const epoch = (epochRef.current += 1);
      // Unlock audio within the tap gesture so the end beep is allowed to sound later.
      if (!audioRef.current) audioRef.current = createAudioContext();
      unlockAudio(audioRef.current);
      void acquireWakeLock().then((s) => {
        if (epochRef.current !== epoch) {
          void releaseWakeLock(s);
          return;
        }
        wakeRef.current = s;
      });
      remainingRef.current = totalSec;
      setActive({ exerciseKey, exerciseName, phase: 'running', remainingSec: totalSec });
      intervalRef.current = setInterval(() => {
        remainingRef.current -= 1;
        if (remainingRef.current <= 0) {
          fire(exerciseKey, exerciseName);
        } else {
          const r = remainingRef.current;
          setActive((prev) =>
            prev && prev.phase === 'running' ? { ...prev, remainingSec: r } : prev,
          );
        }
      }, 1000);
    },
    [clearTimers, dropWakeLock, fire],
  );

  useEffect(() => {
    const onVisibility = () => {
      // The browser auto-releases the screen wake lock when the page is hidden; null our
      // ref so we don't later release a dead sentinel.
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        wakeRef.current = null;
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
      clearInterval(intervalRef.current);
      clearTimeout(dismissRef.current);
      void releaseWakeLock(wakeRef.current);
    };
  }, []);

  return (
    <RestTimerContext.Provider value={{ active, start, cancel: reset }}>
      {children}
      {active?.phase === 'done' && (
        <RestAlarmOverlay exerciseName={active.exerciseName} onDismiss={reset} />
      )}
    </RestTimerContext.Provider>
  );
}
```

- [ ] **Step 6: Run test to verify it passes**

Run: `pnpm exec vitest run tests/ui/today/RestTimerProvider.test.tsx`
Expected: PASS (5 tests).

- [ ] **Step 7: Commit**

```bash
git add src/ui/today/RestTimerProvider.tsx src/ui/today/RestAlarmOverlay.tsx tests/ui/today/RestTimerProvider.test.tsx messages/pl.json
git commit -m "feat: rest-timer provider + full-screen alarm overlay"
```

---

### Task 3: `RestTimerButton`

The thin per-exercise control: a `Timer` icon when idle, a stop icon + live `M:SS` countdown when this exercise is the active running timer. Pure consumer of `useRestTimer` — no logic of its own.

**Files:**
- Create: `src/ui/today/RestTimerButton.tsx`
- Test: `tests/ui/today/RestTimerButton.test.tsx`
- Modify: `messages/pl.json` (add `restTimerStart`, `restTimerCancel` to the `Today` namespace, after the `restTimerDone` line added in Task 2)

**Interfaces:**
- Consumes (from Task 2): `useRestTimer`, `RestTimerProvider`.
- Produces: `RestTimerButton({ exerciseKey, exerciseName, restSec }: { exerciseKey: string; exerciseName: string; restSec: number })`

- [ ] **Step 1: Add the i18n keys**

In `messages/pl.json`, in the `Today` namespace immediately after the `"restTimerDone": ...` line (added in Task 2), add:

```json
    "restTimerStart": "Uruchom minutnik przerwy",
    "restTimerCancel": "Zatrzymaj minutnik",
```

- [ ] **Step 2: Write the failing test**

Create `tests/ui/today/RestTimerButton.test.tsx`:

```tsx
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { RestTimerProvider } from '@/ui/today/RestTimerProvider';
import { RestTimerButton } from '@/ui/today/RestTimerButton';

vi.mock('@/ui/today/restTimerEffects', () => ({
  createAudioContext: vi.fn(() => ({})),
  unlockAudio: vi.fn(),
  playBeepPattern: vi.fn(),
  vibrateOnce: vi.fn(),
  acquireWakeLock: vi.fn(async () => null),
  releaseWakeLock: vi.fn(async () => {}),
}));

const messages = {
  Today: {
    restTimerStart: 'Uruchom minutnik przerwy',
    restTimerCancel: 'Zatrzymaj minutnik',
    restTimerDone: 'Koniec przerwy',
  },
};

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    <RestTimerProvider>{ui}</RestTimerProvider>
  </NextIntlClientProvider>
);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('RestTimerButton', () => {
  it('shows a start control labelled for the rest timer', () => {
    render(wrap(<RestTimerButton exerciseKey="0:0" exerciseName="Dead Hang" restSec={60} />));
    expect(screen.getByRole('button', { name: 'Uruchom minutnik przerwy' })).toBeInTheDocument();
  });

  it('starts a countdown on click and shows M:SS', () => {
    render(wrap(<RestTimerButton exerciseKey="0:0" exerciseName="Dead Hang" restSec={60} />));
    fireEvent.click(screen.getByRole('button', { name: 'Uruchom minutnik przerwy' }));
    const running = screen.getByRole('button', { name: 'Zatrzymaj minutnik' });
    expect(running).toHaveTextContent('1:00');
  });

  it('clicking the running control cancels it', () => {
    render(wrap(<RestTimerButton exerciseKey="0:0" exerciseName="Dead Hang" restSec={60} />));
    fireEvent.click(screen.getByRole('button', { name: 'Uruchom minutnik przerwy' }));
    fireEvent.click(screen.getByRole('button', { name: 'Zatrzymaj minutnik' }));
    expect(screen.getByRole('button', { name: 'Uruchom minutnik przerwy' })).toBeInTheDocument();
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm exec vitest run tests/ui/today/RestTimerButton.test.tsx`
Expected: FAIL — cannot resolve `@/ui/today/RestTimerButton`.

- [ ] **Step 4: Write the implementation**

Create `src/ui/today/RestTimerButton.tsx`:

```tsx
'use client';

import { Square, Timer } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useRestTimer } from './RestTimerProvider';

function mmss(totalSec: number): string {
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function RestTimerButton({
  exerciseKey,
  exerciseName,
  restSec,
}: {
  exerciseKey: string;
  exerciseName: string;
  restSec: number;
}) {
  const t = useTranslations('Today');
  const { active, start, cancel } = useRestTimer();
  const isRunning = active?.exerciseKey === exerciseKey && active.phase === 'running';

  if (isRunning) {
    return (
      <button
        type="button"
        onClick={cancel}
        aria-label={t('restTimerCancel')}
        className="inline-flex items-center gap-1 self-start text-xs tabular-nums text-sky-400"
      >
        <Square className="size-3.5" aria-hidden />
        {mmss(active.remainingSec)}
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => start(exerciseKey, exerciseName, restSec)}
      aria-label={t('restTimerStart')}
      className="inline-flex items-center self-start text-sky-400"
    >
      <Timer className="size-3.5" aria-hidden />
    </button>
  );
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm exec vitest run tests/ui/today/RestTimerButton.test.tsx`
Expected: PASS (3 tests).

- [ ] **Step 6: Commit**

```bash
git add src/ui/today/RestTimerButton.tsx tests/ui/today/RestTimerButton.test.tsx messages/pl.json
git commit -m "feat: per-exercise rest-timer button with live countdown"
```

---

### Task 4: Wire into `SessionLogger` + `TodayClient`

Render the button beside the existing "przerwa" text, mount the provider once in `TodayClient`, and keep the existing `SessionLogger` rest_sec test green by giving it the new i18n keys.

**Files:**
- Modify: `src/ui/today/SessionLogger.tsx` (import + the rest-display block at lines 399–401)
- Modify: `src/ui/today/TodayClient.tsx` (import + wrap the returned tree)
- Modify: `tests/ui/today/SessionLogger.test.tsx` (add new keys to `wrap()` messages; add two assertions)

**Interfaces:**
- Consumes (from Tasks 2–3): `RestTimerProvider`, `RestTimerButton`.
- Produces: nothing new (integration only).

- [ ] **Step 1: Update the existing `SessionLogger` test (keys + new assertions)**

In `tests/ui/today/SessionLogger.test.tsx`, in the `wrap()` helper's `Today` messages object (after `restLabel: 'przerwa',` near line 43), add:

```ts
        restTimerStart: 'Uruchom minutnik przerwy',
        restTimerCancel: 'Zatrzymaj minutnik',
        restTimerDone: 'Koniec przerwy',
```

Then add two tests inside the `describe('SessionLogger', ...)` block (the `planned` fixture has no `rest_sec`; the file already defines a planned-with-rest fixture used by the "renders the rest interval" test near line 468 — reuse that pattern by defining a local fixture in each new test):

```tsx
  it('shows a rest-timer start button for an exercise with rest_sec', () => {
    const withRest = {
      title: 'X',
      blocks: [
        {
          name: 'Blok',
          exercises: [{ exercise_name: 'Dead Hang', target: { sets: 2, reps: 5, rest_sec: 90 } }],
        },
      ],
    };
    render(wrap(<SessionLogger planItemId="pi-1" planned={withRest} onSubmit={vi.fn()} />));
    expect(
      screen.getByRole('button', { name: 'Uruchom minutnik przerwy' }),
    ).toBeInTheDocument();
  });

  it('shows no rest-timer button when rest_sec is absent', () => {
    render(wrap(<SessionLogger planItemId="pi-1" planned={planned} onSubmit={vi.fn()} />));
    expect(screen.queryByRole('button', { name: 'Uruchom minutnik przerwy' })).toBeNull();
  });
```

- [ ] **Step 2: Run the new assertions to verify they fail**

Run: `pnpm exec vitest run tests/ui/today/SessionLogger.test.tsx`
Expected: FAIL — the "shows a rest-timer start button" test fails (no button rendered yet). The existing rest_sec test still passes.

- [ ] **Step 3: Render the button in `SessionLogger`**

In `src/ui/today/SessionLogger.tsx`, add the import after line 12 (`import { ExerciseVideoToggle } ...`):

```tsx
import { RestTimerButton } from './RestTimerButton';
```

Replace the rest-display block (lines 399–401):

```tsx
              {restSec !== undefined && (
                <p className="text-xs text-neutral-500">{`${t('restLabel')}: ${formatDuration(restSec)}`}</p>
              )}
```

with:

```tsx
              {restSec !== undefined && (
                <div className="flex items-center gap-2">
                  <p className="text-xs text-neutral-500">{`${t('restLabel')}: ${formatDuration(restSec)}`}</p>
                  <RestTimerButton
                    exerciseKey={exKey}
                    exerciseName={ex.exercise_name}
                    restSec={restSec}
                  />
                </div>
              )}
```

- [ ] **Step 4: Mount the provider in `TodayClient`**

In `src/ui/today/TodayClient.tsx`, add the import after line 11 (`import { UnclosedDaysBanner } ...`):

```tsx
import { RestTimerProvider } from './RestTimerProvider';
```

Wrap the returned tree: change the opening `return (` / `<>` (lines 113–114) and the closing `</>` / `);` (lines 140–141) so the existing fragment is wrapped by `<RestTimerProvider>...</RestTimerProvider>`:

```tsx
  return (
    <RestTimerProvider>
      {(unclosedCount ?? 0) > 0 && unclosedEarliestLabel && (
        <UnclosedDaysBanner
          count={unclosedCount ?? 0}
          earliestLabel={unclosedEarliestLabel}
          todayHasPlan={todayHasPlan}
          resumed={resumed}
        />
      )}
      {daySummary && <DaySummaryCard title={t('summaryTitle')} content={daySummary} />}
      <TodayList
        items={items}
        videos={videos}
        closeDay={dayClosed ? undefined : closeDay}
        readOnly={dayClosed}
      />
      {showCard && <CloseDayCard today={today} closeDay={closeDay} />}
      {toastShown && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-20 left-1/2 z-30 max-w-xs -translate-x-1/2 rounded-lg border border-amber-500/40 bg-[#221b0a] px-4 py-2 text-center text-sm text-amber-100 shadow-lg"
        >
          {tClose('processing')}
        </div>
      )}
    </RestTimerProvider>
  );
```

(The `<RestTimerProvider>` replaces the bare `<>`/`</>` fragment — it renders its children plus the overlay, so it is a valid single root.)

- [ ] **Step 5: Run the full today test suite to verify green**

Run: `pnpm exec vitest run tests/ui/today/`
Expected: PASS — all today tests, including the new SessionLogger assertions and the unchanged `TodayClient` / rest_sec tests.

- [ ] **Step 6: Typecheck + lint the touched files**

Run: `pnpm exec tsc --noEmit && pnpm lint`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add src/ui/today/SessionLogger.tsx src/ui/today/TodayClient.tsx tests/ui/today/SessionLogger.test.tsx
git commit -m "feat: wire rest-timer button into today exercise cards"
```

---

## Self-Review Notes (addressed)

- **Spec coverage:** Wake Lock (Task 1 `acquireWakeLock`/`releaseWakeLock`, held through the flash in Task 2 `fire`/`reset`); 2s full-screen flash (Task 2 `ALARM_VISIBLE_MS` + `RestAlarmOverlay`); synthesized beep unlocked on tap (Task 1 `unlockAudio`/`playBeepPattern`, Task 2 `start`); single vibration (Task 1 `vibrateOnce`); one-timer-at-a-time + cancelable countdown (Task 2 `start` resets prior run, `reset`); icon beside "przerwa" (Task 4); i18n keys (Tasks 2–3); tests at every layer.
- **Out of scope (per spec):** no duration editing, no cross-navigation persistence, no timer on `SessionReadonly`, no auto-start. Not implemented.
- **Type consistency:** `useRestTimer` signature and `ActiveTimer` shape are identical across Tasks 2–4; `WakeLockSentinelLike` is defined once in Task 1 and imported in Task 2.
- **Degradation:** missing AudioContext / wakeLock / vibrate each no-op (Task 1 guards); the context default no-op lets `SessionLogger` render outside a provider (its standalone tests).
