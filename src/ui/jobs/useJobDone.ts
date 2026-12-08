'use client';

import { useEffect, useRef } from 'react';

type TerminalStatus = 'done' | 'failed';

// Headless watcher: opens a job's SSE stream and fires `onDone` exactly once when the
// job reaches a terminal state. No UI — used to refresh the page the instant a
// background close finishes (the running-jobs poll is too coarse to catch a fast job).
export function useJobDone(jobId: string | null, onDone: (status: TerminalStatus) => void) {
  const onDoneRef = useRef(onDone);
  useEffect(() => {
    onDoneRef.current = onDone;
  });

  useEffect(() => {
    if (!jobId) return;
    const ctl = new AbortController();
    let fired = false;
    const settle = (status: TerminalStatus) => {
      if (fired) return;
      fired = true;
      onDoneRef.current(status);
    };
    (async () => {
      try {
        const resp = await fetch(`/api/jobs/${jobId}/stream`, { signal: ctl.signal });
        if (!resp.ok || !resp.body) return;
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split('\n\n');
          buffer = blocks.pop() ?? '';
          for (const blk of blocks) {
            if (!blk.startsWith('data: ')) continue;
            let ev: { type?: string; payload?: { status?: string } };
            try {
              ev = JSON.parse(blk.slice(6));
            } catch {
              continue;
            }
            // `end` (live finish) and `hello` (replay of an already-finished job) both
            // carry the terminal status.
            const status = ev.payload?.status;
            if (
              (ev.type === 'end' || ev.type === 'hello') &&
              (status === 'done' || status === 'failed')
            ) {
              settle(status);
              return;
            }
          }
        }
        // Clean EOF without an explicit terminal event (e.g. server restart closed the
        // stream). The job has almost certainly ended — settle so the closed view is
        // re-fetched and "in flight" can't stick. A refresh re-adopts a still-running
        // job via the poll, so a premature settle self-corrects.
        settle('done');
      } catch {
        // Aborted (unmount / jobId change) or a network error: do NOT settle — a
        // premature clear would flicker the CTA. The running-jobs poll is the backstop.
      }
    })();
    return () => ctl.abort();
  }, [jobId]);
}
