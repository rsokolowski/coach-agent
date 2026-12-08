import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { UnclosedDaysBanner } from '@/ui/today/UnclosedDaysBanner';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

describe('UnclosedDaysBanner (unclosed comeback variant)', () => {
  it('promises a fresh plan when today has none', () => {
    const { container } = render(
      wrap(<UnclosedDaysBanner count={2} earliestLabel="15 czerwca" todayHasPlan={false} />),
    );
    expect(container.textContent).toContain('ułożę plan na dziś');
    expect(container.textContent).not.toContain('dopasuję dzisiejszy plan');
  });

  it('promises to adjust the existing plan when today already has one', () => {
    const { container } = render(
      wrap(<UnclosedDaysBanner count={2} earliestLabel="15 czerwca" todayHasPlan />),
    );
    expect(container.textContent).toContain('dopasuję dzisiejszy plan');
    expect(container.textContent).not.toContain('ułożę plan na dziś');
  });
});
