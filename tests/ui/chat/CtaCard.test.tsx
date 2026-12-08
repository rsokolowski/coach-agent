import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import messages from '@/../messages/pl.json';
import { CtaCard } from '@/ui/chat/CtaCard';

function wrap(node: ReactNode) {
  return (
    <NextIntlClientProvider locale="pl" messages={messages}>
      {node}
    </NextIntlClientProvider>
  );
}

describe('CtaCard', () => {
  it('renders nothing when there is no cta', () => {
    const { container } = render(wrap(<CtaCard cta={undefined} vapidPublicKey="" />));
    expect(container).toBeEmptyDOMElement();
  });

  it('renders the plan-ready card with a link to /today', async () => {
    render(wrap(<CtaCard cta="plan_ready" vapidPublicKey="" />));
    const link = await screen.findByRole('link', { name: messages.Cta.planReadyCta });
    expect(link).toHaveAttribute('href', '/today');
    expect(screen.getByText(messages.Cta.planReadyTitle)).toBeInTheDocument();
  });
});
