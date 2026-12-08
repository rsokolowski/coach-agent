import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { UsageTable } from '@/ui/admin/UsageTable';
import type { AdminUsage } from '@/server/admin/usage';

const data: AdminUsage = {
  totalUsers: 1, orphanCostUsd: 0,
  users: [{
    userId: 'u1', email: 'a@x.test', name: 'A', lastActive: new Date('2026-06-22T08:00:00Z'),
    costUsd: 0.14, inTokens: 300, outTokens: 130, cachedTokens: 10, calls: 4,
    messages: 3, sessions: 1, photos: 2, goals: 1, activeGoalName: 'Cel',
    days: [{ date: '2026-06-22', costUsd: 0.13, inTokens: 300, outTokens: 130, cachedTokens: 10, calls: 3,
      activities: [{ source: 'chat', model: 'gemini-3.5-flash', costUsd: 0.03, inTokens: 100, outTokens: 50, cachedTokens: 10, calls: 2 }] }],
  }],
};

function renderTable() {
  return render(
    <NextIntlClientProvider locale="pl" messages={messages}>
      <UsageTable data={data} />
    </NextIntlClientProvider>,
  );
}

describe('UsageTable', () => {
  it('shows users, expands to days, expands to activities', () => {
    renderTable();
    expect(screen.getByText('a@x.test')).toBeInTheDocument();
    // days hidden initially
    expect(screen.queryByText('2026-06-22')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /a@x.test/ }));
    const day = screen.getByRole('button', { name: /2026-06-22/ });
    expect(day).toBeInTheDocument();
    fireEvent.click(day);
    expect(screen.getByText(messages.AdminUsage.sourceChat)).toBeInTheDocument();
  });
});
