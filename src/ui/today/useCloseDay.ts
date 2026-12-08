'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';

export type CloseDayState = {
  jobId: string | null;
  busy: boolean;
  error: string | null;
  start: (date: string) => Promise<void>;
  // Adopt a close-day job someone else started (combined save+close response, or a
  // running job discovered via polling after a reload).
  adopt: (jobId: string) => void;
  // Drop the adopted job id once the job finished or failed so the card returns to
  // offering a fresh close instead of staying hidden behind a stale "in flight".
  clear: () => void;
};

export function useCloseDay(): CloseDayState {
  const t = useTranslations('CloseDay');
  const [jobId, setJobId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async (date: string) => {
    // A close already in flight (busy POST or adopted job) — nothing to do.
    if (busy || jobId) return;
    setBusy(true);
    setError(null);
    try {
      const resp = await fetch('/api/day/close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date }),
      });
      if (!resp.ok) {
        let msg = `${t('failedStatus')} (HTTP ${resp.status})`;
        try {
          const body = (await resp.json()) as { error?: string };
          if (body?.error) msg = `${t('failedStatus')}: ${body.error}`;
        } catch {
          /* response wasn't JSON — keep status fallback */
        }
        setError(msg);
        return;
      }
      const data = (await resp.json()) as { job_id?: string };
      if (data.job_id) setJobId(data.job_id);
      else setError(`${t('failedStatus')}: missing job_id`);
    } catch (err) {
      setError(`${t('failedStatus')}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  };

  return {
    jobId,
    busy,
    error,
    start,
    adopt: (id: string) => setJobId(id),
    clear: () => setJobId(null),
  };
}
