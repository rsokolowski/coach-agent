import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { RestTimerProvider } from '@/ui/today/RestTimerProvider';
import { RestTimerButton } from '@/ui/today/RestTimerButton';

vi.mock('@/ui/today/restTimerEffects', () => ({
  createAudioContext: vi.fn(() => ({})),
  unlockAudio: vi.fn(),
  playBeepPattern: vi.fn(),
  vibrateOnce: vi.fn(),
  acquireWakeLock: vi.fn(async () => null),
  releaseWakeLock: vi.fn(async () => {}),
}));

const messages = {
  Today: {
    restTimerStart: 'Uruchom minutnik przerwy',
    restTimerCancel: 'Zatrzymaj minutnik',
    restTimerDone: 'Koniec przerwy',
  },
};

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    <RestTimerProvider>{ui}</RestTimerProvider>
  </NextIntlClientProvider>
);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('RestTimerButton', () => {
  it('shows a start control labelled for the rest timer', () => {
    render(wrap(<RestTimerButton exerciseKey="0:0" exerciseName="Dead Hang" restSec={60} />));
    expect(screen.getByRole('button', { name: 'Uruchom minutnik przerwy' })).toBeInTheDocument();
  });

  it('starts a countdown on click and shows M:SS', () => {
    render(wrap(<RestTimerButton exerciseKey="0:0" exerciseName="Dead Hang" restSec={60} />));
    fireEvent.click(screen.getByRole('button', { name: 'Uruchom minutnik przerwy' }));
    const running = screen.getByRole('button', { name: 'Zatrzymaj minutnik' });
    expect(running).toHaveTextContent('1:00');
  });

  it('clicking the running control cancels it', () => {
    render(wrap(<RestTimerButton exerciseKey="0:0" exerciseName="Dead Hang" restSec={60} />));
    fireEvent.click(screen.getByRole('button', { name: 'Uruchom minutnik przerwy' }));
    fireEvent.click(screen.getByRole('button', { name: 'Zatrzymaj minutnik' }));
    expect(screen.getByRole('button', { name: 'Uruchom minutnik przerwy' })).toBeInTheDocument();
  });
});
