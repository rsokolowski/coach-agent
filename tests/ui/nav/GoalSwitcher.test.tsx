import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { GoalSwitcher } from '@/ui/nav/GoalSwitcher';

const messages = {
  GoalSwitcher: {
    newGoal: 'Nowy cel',
    draftLabel: 'Nowy cel (szkic)',
    active: 'aktywny',
    completed: 'ukończony',
    lastActive: 'ostatnio aktywny',
    open: 'Zmień cel',
    discardDraftTitle: 'Porzucić nowy cel?',
    discardDraftBody: 'Niezapisany szkic nowego celu zostanie usunięty i nie da się go odzyskać.',
    discardDraftConfirm: 'Porzuć',
    discardDraftCancel: 'Anuluj',
  },
};
const t = messages.GoalSwitcher;

type Goal = {
  id: string;
  name: string;
  status: string;
  completedAt: string | null;
  lastActivityAt: string;
};

const now = () => new Date().toISOString();

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

function renderSwitcher(opts: {
  goals?: Goal[];
  selected?: { id: string; name: string; status: string } | null;
  switchAction?: (goalId: string) => Promise<void>;
  newGoalAction?: () => Promise<void>;
} = {}) {
  const switchAction = opts.switchAction ?? vi.fn(async () => {});
  const newGoalAction = opts.newGoalAction ?? vi.fn(async () => {});
  render(
    wrap(
      <GoalSwitcher
        goals={opts.goals ?? []}
        selected={opts.selected ?? null}
        switchAction={switchAction}
        newGoalAction={newGoalAction}
      />,
    ),
  );
  return { switchAction, newGoalAction };
}

const trigger = () => screen.getByRole('button', { name: t.open });

afterEach(() => vi.clearAllMocks());

describe('GoalSwitcher', () => {
  it('shows the selected goal name in the trigger', () => {
    renderSwitcher({
      goals: [{ id: 'g1', name: 'Podciąganie OAC', status: 'active', completedAt: null, lastActivityAt: now() }],
      selected: { id: 'g1', name: 'Podciąganie OAC', status: 'active' },
    });
    expect(trigger()).toHaveTextContent('Podciąganie OAC');
  });

  it('shows the draft label in the trigger when the selected goal is a draft', () => {
    renderSwitcher({
      goals: [{ id: 'g1', name: 'Podciąganie OAC', status: 'active', completedAt: null, lastActivityAt: now() }],
      selected: { id: 'd1', name: 'roboczy', status: 'draft' },
    });
    expect(trigger()).toHaveTextContent(t.draftLabel);
  });

  it('falls back to "Nowy cel" in the trigger when nothing is selected', () => {
    renderSwitcher({ goals: [], selected: null });
    expect(trigger()).toHaveTextContent(t.newGoal);
  });

  it('is closed initially and toggles open with aria-expanded', () => {
    renderSwitcher({
      goals: [{ id: 'g1', name: 'Cel A', status: 'active', completedAt: null, lastActivityAt: now() }],
      selected: { id: 'g1', name: 'Cel A', status: 'active' },
    });
    expect(trigger()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    fireEvent.click(trigger());
    expect(trigger()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('menu')).toBeInTheDocument();
  });

  it('reveals a "Nowy cel" item when opened', () => {
    renderSwitcher({
      goals: [{ id: 'g1', name: 'Cel A', status: 'active', completedAt: null, lastActivityAt: now() }],
      selected: { id: 'g1', name: 'Cel A', status: 'active' },
    });
    fireEvent.click(trigger());
    expect(screen.getByRole('menuitem', { name: t.newGoal })).toBeInTheDocument();
  });

  it('renders a completed goal with the completed label', () => {
    renderSwitcher({
      goals: [
        { id: 'g1', name: 'Cel A', status: 'active', completedAt: null, lastActivityAt: now() },
        { id: 'g2', name: 'Maraton', status: 'completed', completedAt: now(), lastActivityAt: now() },
      ],
      selected: { id: 'g1', name: 'Cel A', status: 'active' },
    });
    fireEvent.click(trigger());
    const item = screen.getByRole('menuitem', { name: new RegExp(`Maraton`) });
    expect(item).toHaveTextContent('Maraton');
    expect(item).toHaveTextContent(t.completed);
  });

  it('invokes switchAction with the goal id when a goal row is chosen', () => {
    const { switchAction } = renderSwitcher({
      goals: [
        { id: 'g1', name: 'Cel A', status: 'active', completedAt: null, lastActivityAt: now() },
        { id: 'g2', name: 'Cel B', status: 'paused', completedAt: null, lastActivityAt: now() },
      ],
      selected: { id: 'g1', name: 'Cel A', status: 'active' },
    });
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole('menuitem', { name: new RegExp('Cel B') }));
    expect(switchAction).toHaveBeenCalledWith('g2');
  });

  it('invokes newGoalAction when "Nowy cel" is chosen', () => {
    const { newGoalAction } = renderSwitcher({
      goals: [{ id: 'g1', name: 'Cel A', status: 'active', completedAt: null, lastActivityAt: now() }],
      selected: { id: 'g1', name: 'Cel A', status: 'active' },
    });
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole('menuitem', { name: t.newGoal }));
    expect(newGoalAction).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape', () => {
    renderSwitcher({
      goals: [{ id: 'g1', name: 'Cel A', status: 'active', completedAt: null, lastActivityAt: now() }],
      selected: { id: 'g1', name: 'Cel A', status: 'active' },
    });
    fireEvent.click(trigger());
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  // F8: a goal that's completed but still active stays in the active group (not the
  // completed section) — it must still carry a ✓ marker + "ukończony" so completion is visible.
  it('marks a completed-but-active goal with a ✓ and the completed label in the active group', () => {
    renderSwitcher({
      goals: [
        {
          id: 'g1',
          name: 'Podciąganie OAC',
          status: 'active',
          completedAt: now(),
          lastActivityAt: now(),
        },
      ],
      selected: { id: 'g1', name: 'Podciąganie OAC', status: 'active' },
    });
    fireEvent.click(trigger());
    const item = screen.getByRole('menuitem', { name: new RegExp('Podciąganie OAC') });
    // Still flagged active (loggable) AND completed.
    expect(item).toHaveTextContent(t.active);
    expect(item).toHaveTextContent(t.completed);
    // The lucide Check renders an aria-hidden svg; assert one exists in the row.
    expect(item.querySelector('svg')).not.toBeNull();
  });

  it('does NOT mark a not-yet-completed active goal as completed', () => {
    renderSwitcher({
      goals: [{ id: 'g1', name: 'Cel A', status: 'active', completedAt: null, lastActivityAt: now() }],
      selected: { id: 'g1', name: 'Cel A', status: 'active' },
    });
    fireEvent.click(trigger());
    const item = screen.getByRole('menuitem', { name: new RegExp('Cel A') });
    expect(item).toHaveTextContent(t.active);
    expect(item).not.toHaveTextContent(t.completed);
  });

  // F9: switching away from a draft (the currently-selected goal) must confirm first —
  // the unsaved draft would be discarded. Gated purely on `selected.status === 'draft'`,
  // not on chat presence (which the client can't see freshly — see the F9 staleness bug).
  it('confirms before switching away from a draft, and switches on confirm', () => {
    const { switchAction } = renderSwitcher({
      goals: [{ id: 'g1', name: 'Cel A', status: 'active', completedAt: null, lastActivityAt: now() }],
      selected: { id: 'd1', name: 'roboczy', status: 'draft' },
    });
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole('menuitem', { name: new RegExp('Cel A') }));
    // The switch is staged behind a confirm, not fired yet.
    expect(switchAction).not.toHaveBeenCalled();
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent(t.discardDraftTitle);
    expect(dialog).toHaveTextContent(t.discardDraftBody);

    fireEvent.click(screen.getByRole('button', { name: t.discardDraftConfirm }));
    expect(switchAction).toHaveBeenCalledWith('g1');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('cancel aborts the switch away from a draft with no state change', () => {
    const { switchAction } = renderSwitcher({
      goals: [{ id: 'g1', name: 'Cel A', status: 'active', completedAt: null, lastActivityAt: now() }],
      selected: { id: 'd1', name: 'roboczy', status: 'draft' },
    });
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole('menuitem', { name: new RegExp('Cel A') }));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: t.discardDraftCancel }));
    expect(switchAction).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('also confirms before opening "Nowy cel" from a draft', () => {
    const { newGoalAction } = renderSwitcher({
      goals: [{ id: 'g1', name: 'Cel A', status: 'active', completedAt: null, lastActivityAt: now() }],
      selected: { id: 'd1', name: 'roboczy', status: 'draft' },
    });
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole('menuitem', { name: t.newGoal }));
    expect(newGoalAction).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: t.discardDraftConfirm }));
    expect(newGoalAction).toHaveBeenCalledTimes(1);
  });

  it('switches without confirmation when the current goal is not a draft', () => {
    const { switchAction } = renderSwitcher({
      goals: [
        { id: 'g1', name: 'Cel A', status: 'active', completedAt: null, lastActivityAt: now() },
        { id: 'g2', name: 'Cel B', status: 'paused', completedAt: null, lastActivityAt: now() },
      ],
      selected: { id: 'g1', name: 'Cel A', status: 'active' },
    });
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole('menuitem', { name: new RegExp('Cel B') }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(switchAction).toHaveBeenCalledWith('g2');
  });
});
