'use client';
import { useEffect, useRef } from 'react';
import { runResumableTurnStream, type TurnEvent, type TurnTerminal } from './turnStream';

// Headless: tails a turn's resumable stream, reconnecting on EOF and on
// visibilitychange→visible, deduping by id. Not wired into any page yet (Phase 1 is
// additive); this is the foundation the chat/close_day UI adopts in a later phase.
export function useTurnStream(
  turnId: string | null,
  handlers: {
    onEvent: (ev: TurnEvent) => void;
    onTerminal?: (s: TurnTerminal) => void;
    // Fired on an attempt bump (turn re-claimed mid-watch): the consumer discards the prior
    // attempt's rendered state before the new events apply (§16 Md3). The cursor is rewound
    // inside the stream reader; this hook just forwards the signal.
    onReset?: () => void;
    // Fired for each live-turn activity pulse (thinking/writing); the consumer stamps the
    // working card. Just forwarded to the stream reader.
    onActivity?: (phase: 'thinking' | 'writing') => void;
  },
): void {
  const ref = useRef(handlers);
  useEffect(() => { ref.current = handlers; });

  useEffect(() => {
    if (!turnId) return;
    // Persist the cursor AND the attempt baseline across restarts so an abort+restart (on
    // revisit) resumes from the high-water mark instead of re-delivering the whole transcript,
    // and still detects a re-claim that bumped the attempt while we were hidden (the reconnect's
    // hello.attempt > the persisted baseline → reset). A fresh-per-run tracker would treat that
    // higher hello.attempt as a new baseline and miss the bump (§16 Md3).
    const highWater = { id: 0 };
    const attemptTracker = { attempt: 0 };
    let current: AbortController | null = null;
    let done = false;

    const start = () => {
      if (done) return;
      current?.abort(); // drop any idle/in-flight connection before reopening
      const ac = new AbortController();
      current = ac;
      void runResumableTurnStream(turnId, {
        fetchImpl: fetch,
        highWater,
        attemptTracker,
        onEvent: (ev) => ref.current.onEvent(ev),
        onReset: () => ref.current.onReset?.(),
        onActivity: (phase) => ref.current.onActivity?.(phase),
        onTerminal: (s) => { done = true; ref.current.onTerminal?.(s); },
        signal: ac.signal,
      });
    };
    const onVisible = () => { if (document.visibilityState === 'visible') start(); };
    document.addEventListener('visibilitychange', onVisible);
    start();
    return () => {
      done = true;
      current?.abort();
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [turnId]);
}
