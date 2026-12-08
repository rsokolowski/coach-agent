'use client';

import { useTransition } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { setLlmKillSwitch } from './actions';

// Toggle for the LLM kill switch. Confirms before HALTING (it stops the coach for every user);
// resuming needs no confirm. The server action revalidates the page, refreshing `active`.
export function KillSwitchControl({ active }: { active: boolean }) {
  const t = useTranslations('AdminSystem');
  const [isPending, startTransition] = useTransition();

  function toggle() {
    const next = !active;
    if (next && !window.confirm(t('confirmHalt'))) return;
    startTransition(async () => {
      await setLlmKillSwitch(next);
    });
  }

  return (
    <Button
      type="button"
      size="sm"
      variant={active ? 'default' : 'destructive'}
      disabled={isPending}
      onClick={toggle}
    >
      {active ? t('resume') : t('halt')}
    </Button>
  );
}
