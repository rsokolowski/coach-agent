'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { useTranslations } from 'next-intl';
import { Check, ChevronDown, Plus } from 'lucide-react';
import { USER_TZ } from '@/lib/format';

export type SwitcherGoal = {
  id: string;
  name: string;
  status: string;
  completedAt: string | null;
  lastActivityAt: string;
};

type SelectedGoal = { id: string; name: string; status: string } | null;

// Short "5 cze" style date in the user's timezone, for the paused-goals "last active" line.
// The app prefers explicit dates over fuzzy relative times (see CLAUDE.md time/locale).
const dayMonthFmt = new Intl.DateTimeFormat('pl-PL', {
  day: 'numeric',
  month: 'short',
  timeZone: USER_TZ,
});

const itemClass =
  'flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-neutral-200 hover:bg-neutral-800 disabled:opacity-60';

export function GoalSwitcher({
  goals,
  selected,
  switchAction,
  newGoalAction,
}: {
  goals: SwitcherGoal[];
  selected: SelectedGoal;
  switchAction: (goalId: string) => Promise<void>;
  newGoalAction: () => Promise<void>;
}) {
  const t = useTranslations('GoalSwitcher');
  const [open, setOpen] = useState(false);
  const [isPending, startTransition] = useTransition();
  // F9: when the currently-selected goal is a draft, a switch (to a goal or "Nowy cel") first
  // stages a confirm dialog instead of firing — switching away discards the unsaved draft.
  // `null` = no pending action; a function = the staged switch to run on confirm.
  const [pendingSwitch, setPendingSwitch] = useState<(() => void) | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [open]);

  // A draft is "what you're viewing" during onboarding/new-goal but never appears in
  // the list (listUserGoals excludes drafts), so the trigger needs its own label.
  const triggerLabel =
    selected?.status === 'draft' ? t('draftLabel') : (selected?.name ?? t('newGoal'));

  // listUserGoals already orders active-first then by recency; split into groups while
  // preserving that order. Completed goals get their own ✓-marked section at the bottom.
  const active = goals.filter((g) => g.status === 'active');
  const completed = goals.filter((g) => g.completedAt != null && g.status !== 'active');
  const paused = goals.filter((g) => g.status !== 'active' && g.completedAt == null);

  // Stage `run` behind a confirm when the selected goal is an unsaved draft — switching away
  // discards it (F9); otherwise fire immediately.
  const guardSwitch = (run: () => void) => {
    setOpen(false);
    if (selected?.status === 'draft') {
      setPendingSwitch(() => run);
    } else {
      run();
    }
  };
  const onPick = (goalId: string) => {
    guardSwitch(() => startTransition(() => switchAction(goalId)));
  };
  const onNew = () => {
    guardSwitch(() => startTransition(() => newGoalAction()));
  };
  const confirmSwitch = () => {
    const run = pendingSwitch;
    setPendingSwitch(null);
    run?.();
  };
  const cancelSwitch = () => setPendingSwitch(null);

  const renderRow = (g: SwitcherGoal, kind: 'active' | 'paused' | 'completed') => {
    const isSelected = selected?.id === g.id;
    // F8: an active goal can also be completed (completion is orthogonal to status — it stays
    // active + loggable). Mark it ✓ in the active group so the achievement stays visible.
    const activeCompleted = kind === 'active' && g.completedAt != null;
    const showCheck = kind === 'completed' || activeCompleted;
    return (
      <button
        key={g.id}
        type="button"
        role="menuitem"
        aria-current={isSelected ? 'true' : undefined}
        disabled={isPending}
        onClick={() => onPick(g.id)}
        className={itemClass}
      >
        {showCheck ? (
          <Check className="size-4 shrink-0 text-green-500" aria-hidden />
        ) : (
          <span className="size-4 shrink-0" aria-hidden />
        )}
        <span className="min-w-0 flex-1">
          <span className="block truncate">{g.name}</span>
          {kind === 'active' && (
            <span className="block text-xs text-neutral-500">
              {activeCompleted ? `${t('active')} · ${t('completed')}` : t('active')}
            </span>
          )}
          {kind === 'completed' && (
            <span className="block text-xs text-neutral-500">{t('completed')}</span>
          )}
          {kind === 'paused' && (
            <span className="block text-xs text-neutral-500">
              {t('lastActive')}: {dayMonthFmt.format(new Date(g.lastActivityAt))}
            </span>
          )}
        </span>
      </button>
    );
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-label={t('open')}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex max-w-[60vw] items-center gap-1 rounded-md px-1.5 py-1 text-sm font-semibold tracking-tight text-neutral-100 hover:bg-neutral-800"
      >
        <span className="truncate">{triggerLabel}</span>
        <ChevronDown className="size-4 shrink-0 text-neutral-400" aria-hidden />
      </button>

      {open && (
        <div
          role="menu"
          aria-label={t('open')}
          className="absolute left-0 z-30 mt-2 max-h-[70vh] w-64 overflow-y-auto overflow-x-hidden rounded-md border border-neutral-800 bg-neutral-900 py-1 shadow-xl"
        >
          {active.map((g) => renderRow(g, 'active'))}
          {paused.map((g) => renderRow(g, 'paused'))}
          {completed.length > 0 && (active.length > 0 || paused.length > 0) && (
            <div className="my-1 border-t border-neutral-800" />
          )}
          {completed.map((g) => renderRow(g, 'completed'))}
          {goals.length > 0 && <div className="my-1 border-t border-neutral-800" />}
          <button
            type="button"
            role="menuitem"
            disabled={isPending}
            onClick={onNew}
            className={itemClass}
          >
            <Plus className="size-4 shrink-0 text-neutral-400" aria-hidden /> {t('newGoal')}
          </button>
        </div>
      )}

      {pendingSwitch && (
        <div
          role="alertdialog"
          aria-modal="true"
          aria-label={t('discardDraftTitle')}
          className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-4"
          onClick={cancelSwitch}
        >
          <div
            className="w-full max-w-sm rounded-lg border border-neutral-800 bg-neutral-900 p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <p className="text-sm font-semibold text-neutral-100">{t('discardDraftTitle')}</p>
            <p className="mt-2 text-sm text-neutral-400">{t('discardDraftBody')}</p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={cancelSwitch}
                className="rounded-md px-3 py-1.5 text-sm text-neutral-300 hover:bg-neutral-800"
              >
                {t('discardDraftCancel')}
              </button>
              <button
                type="button"
                onClick={confirmSwitch}
                className="rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-500"
              >
                {t('discardDraftConfirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
