import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { ToolUseChip } from '@/ui/chat/ToolUseChip';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

describe('ToolUseChip', () => {
  it('shows a friendly Polish label instead of the raw tool name', () => {
    render(wrap(<ToolUseChip name="create_goal" />));
    expect(screen.getByText('Zapisuję Twój cel')).toBeInTheDocument();
    expect(screen.queryByText('create_goal')).not.toBeInTheDocument();
  });

  it('falls back to a generic Polish label for unknown tools', () => {
    render(wrap(<ToolUseChip name="future_tool" />));
    expect(screen.getByText('Pracuję nad tym')).toBeInTheDocument();
    expect(screen.queryByText('future_tool')).not.toBeInTheDocument();
  });

  it('exposes a plain-Polish hover description, never the raw tool name', () => {
    const { container } = render(wrap(<ToolUseChip name="create_goal" />));
    const chip = container.querySelector('span[title]');
    expect(chip).toHaveAttribute('title', messages.Chat.toolDescriptions.create_goal);
    expect(chip?.getAttribute('title')).not.toBe('create_goal');
  });

  it('falls back to a generic hover description for unknown tools', () => {
    const { container } = render(wrap(<ToolUseChip name="future_tool" />));
    const chip = container.querySelector('span[title]');
    expect(chip).toHaveAttribute('title', messages.Chat.toolDescriptions.fallback);
    expect(chip?.getAttribute('title')).not.toBe('future_tool');
  });

  // Calm chips: no per-call status text is ever rendered, for any result. The label + gear
  // are the whole chip; success/failure is never surfaced (the reply / failed-turn notice is).
  it('renders no status text — only the label and gear', () => {
    render(wrap(<ToolUseChip name="update_plan_item" />));
    expect(screen.queryByText('Błąd')).not.toBeInTheDocument();
    expect(screen.queryByText('poprawiam…')).not.toBeInTheDocument();
    expect(screen.queryByText('OK')).not.toBeInTheDocument();
  });

  it('spins the gear while running (explicit prop)', () => {
    render(wrap(<ToolUseChip name="set_plan_day" running />));
    const gear = screen.getByText('⚙');
    expect(gear.className).toContain('animate-spin');
    expect(gear.className).toContain('motion-reduce:animate-none');
  });

  it('does not spin when not running (default / settled chip)', () => {
    render(wrap(<ToolUseChip name="set_plan_day" />));
    expect(screen.getByText('⚙').className).not.toContain('animate-spin');
  });

  it('labels watch_clip in Polish', () => {
    render(wrap(<ToolUseChip name="watch_clip" />));
    expect(screen.getByText('Oglądam nagranie')).toBeInTheDocument();
  });
});
