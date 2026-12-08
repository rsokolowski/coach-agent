import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { CitationsFooter } from '@/ui/chat/CitationsFooter';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={{ Chat: { sources: 'Źródła' } }}>
    {ui}
  </NextIntlClientProvider>
);

describe('CitationsFooter', () => {
  it('renders a Źródła label and numbered links', () => {
    render(
      wrap(
        <CitationsFooter citations={[
          { uri: 'https://a.com/x', title: 'A title' },
          { uri: 'https://b.com/y' },
        ]} />,
      ),
    );
    expect(screen.getByText('Źródła:')).toBeInTheDocument();
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveAttribute('href', 'https://a.com/x');
    expect(links[0]).toHaveTextContent('[1] A title');
    expect(links[1]).toHaveAttribute('href', 'https://b.com/y');
    expect(links[1]).toHaveTextContent('[2] b.com/y');
  });

  it('renders nothing when citations array is empty', () => {
    const { container } = render(wrap(<CitationsFooter citations={[]} />));
    expect(container.firstChild).toBeNull();
  });
});
