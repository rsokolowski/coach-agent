import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { SessionReadonly } from '@/ui/today/SessionReadonly';
import type { ActualPayload } from '@/server/agent/shapes';

const actual: ActualPayload = {
  blocks: [
    {
      name: 'Główna praca',
      exercises: [
        { exercise_name: 'podciąganie', sets: [{ reps: 5, weight_kg: 10, rpe: 8 }, { reps: 4 }] },
        { exercise_name: 'hollow body hold', sets: [], skipped: true },
      ],
    },
  ],
  felt: 'good',
  duration_min: 40,
  user_notes: 'Ciężko, ale poszło.',
};

function withIntl(node: React.ReactNode) {
  return <NextIntlClientProvider locale="pl" messages={messages}>{node}</NextIntlClientProvider>;
}

describe('SessionReadonly', () => {
  it('renders sets, skipped exercises, duration and notes', () => {
    render(withIntl(<SessionReadonly actual={actual} />));
    expect(screen.getByText('podciąganie')).toBeInTheDocument();
    expect(screen.getByText(/5 powt\./)).toBeInTheDocument();
    expect(screen.getByText(/10 kg/)).toBeInTheDocument();
    expect(screen.getByText('pominięte')).toBeInTheDocument();
    expect(screen.getByText(/40 min/)).toBeInTheDocument();
    expect(screen.getByText('Ciężko, ale poszło.')).toBeInTheDocument();
  });
});
