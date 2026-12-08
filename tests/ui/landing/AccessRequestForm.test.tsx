import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';

// The real action pulls @/server/* (DB/auth) into the module graph; stub it so the
// client component renders in jsdom without server-only deps.
vi.mock('@/ui/landing/actions', () => ({
  submitAccessRequest: vi.fn(),
}));

import { AccessRequestForm } from '@/ui/landing/AccessRequestForm';

function renderForm() {
  return render(
    <NextIntlClientProvider locale="pl" messages={messages}>
      <AccessRequestForm />
    </NextIntlClientProvider>,
  );
}

describe('AccessRequestForm', () => {
  it('renders the privacy note with a link to /privacy', () => {
    renderForm();
    const link = screen.getByRole('link', { name: 'polityce prywatności' });
    expect(link).toHaveAttribute('href', '/privacy');
  });
});
