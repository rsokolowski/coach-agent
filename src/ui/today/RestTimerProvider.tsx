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
  // Wall-clock end instant (epoch ms). The countdown is DERIVED from this every tick rather than
  // decremented, so a throttled/background tab that fires late catches up to true elapsed time
  // (and fires the alarm on the first tick after waking past the end) instead of running long.
  const endAtRef = useRef(0);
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
      endAtRef.current = Date.now() + totalSec * 1000;
      setActive({ exerciseKey, exerciseName, phase: 'running', remainingSec: totalSec });
      intervalRef.current = setInterval(() => {
        const remaining = Math.max(0, Math.ceil((endAtRef.current - Date.now()) / 1000));
        if (remaining <= 0) {
          fire(exerciseKey, exerciseName);
        } else {
          setActive((prev) =>
            prev && prev.phase === 'running' ? { ...prev, remainingSec: remaining } : prev,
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
      // Bump the epoch so a still-pending acquireWakeLock() resolves into its own release
      // (via the start() guard) instead of assigning the sentinel to this orphaned ref.
      epochRef.current += 1;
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
