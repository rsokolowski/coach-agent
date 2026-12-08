import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';

// The card's gating reads these as live functions, so mock the module and flip return values
// per test. `onInstallChange` returns a real unsubscribe so the effect cleanup is a no-op.
const mocks = vi.hoisted(() => ({
  isMobile: vi.fn(() => true),
  isStandalone: vi.fn(() => false),
  isIosSafari: vi.fn(() => false),
  hasDeferredPrompt: vi.fn(() => false),
  promptInstall: vi.fn(() => Promise.resolve()),
  readInstallDismissed: vi.fn(() => false),
  rememberInstallDismissed: vi.fn(() => {}),
}));

vi.mock('@/lib/isMobile', () => ({ isMobile: mocks.isMobile }));
vi.mock('@/ui/pwa/installPrompt', () => ({
  isStandalone: mocks.isStandalone,
  isIosSafari: mocks.isIosSafari,
  hasDeferredPrompt: mocks.hasDeferredPrompt,
  promptInstall: mocks.promptInstall,
  readInstallDismissed: mocks.readInstallDismissed,
  rememberInstallDismissed: mocks.rememberInstallDismissed,
  onInstallChange: () => () => {},
}));

import { CtaCard } from '@/ui/chat/CtaCard';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

beforeEach(() => {
  mocks.isMobile.mockReturnValue(true);
  mocks.isStandalone.mockReturnValue(false);
  mocks.isIosSafari.mockReturnValue(false);
  mocks.hasDeferredPrompt.mockReturnValue(false);
  mocks.readInstallDismissed.mockReturnValue(false);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('CtaCard install_pwa branch', () => {
  it('renders the install button on mobile when the deferred prompt is captured', async () => {
    mocks.hasDeferredPrompt.mockReturnValue(true);
    render(wrap(<CtaCard cta="install_pwa" vapidPublicKey="" />));

    const btn = await screen.findByRole('button', { name: messages.Cta.installButton });
    expect(btn).toBeInTheDocument();
    expect(screen.getByText(messages.Cta.installTitle)).toBeInTheDocument();
  });

  it('clicking the install button triggers the native prompt', async () => {
    mocks.hasDeferredPrompt.mockReturnValue(true);
    render(wrap(<CtaCard cta="install_pwa" vapidPublicKey="" />));

    const btn = await screen.findByRole('button', { name: messages.Cta.installButton });
    fireEvent.click(btn);
    await waitFor(() => expect(mocks.promptInstall).toHaveBeenCalledTimes(1));
  });

  it('shows iOS Safari instructions (no button) when no deferred prompt', async () => {
    mocks.hasDeferredPrompt.mockReturnValue(false);
    mocks.isIosSafari.mockReturnValue(true);
    render(wrap(<CtaCard cta="install_pwa" vapidPublicKey="" />));

    expect(await screen.findByText(messages.Cta.installIos)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: messages.Cta.installButton }),
    ).not.toBeInTheDocument();
  });

  it('renders nothing on desktop (not mobile)', () => {
    mocks.isMobile.mockReturnValue(false);
    mocks.hasDeferredPrompt.mockReturnValue(true);
    const { container } = render(wrap(<CtaCard cta="install_pwa" vapidPublicKey="" />));
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing when already installed (standalone)', () => {
    mocks.isStandalone.mockReturnValue(true);
    mocks.hasDeferredPrompt.mockReturnValue(true);
    const { container } = render(wrap(<CtaCard cta="install_pwa" vapidPublicKey="" />));
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing when previously dismissed', () => {
    mocks.readInstallDismissed.mockReturnValue(true);
    mocks.hasDeferredPrompt.mockReturnValue(true);
    const { container } = render(wrap(<CtaCard cta="install_pwa" vapidPublicKey="" />));
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing on mobile non-iOS before the event is captured', () => {
    mocks.hasDeferredPrompt.mockReturnValue(false);
    mocks.isIosSafari.mockReturnValue(false);
    const { container } = render(wrap(<CtaCard cta="install_pwa" vapidPublicKey="" />));
    expect(container).toBeEmptyDOMElement();
  });

  it('dismissing hides the card and remembers the choice', async () => {
    mocks.hasDeferredPrompt.mockReturnValue(true);
    render(wrap(<CtaCard cta="install_pwa" vapidPublicKey="" />));

    await screen.findByRole('button', { name: messages.Cta.installButton });
    fireEvent.click(screen.getByRole('button', { name: messages.Cta.dismiss }));
    expect(mocks.rememberInstallDismissed).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole('button', { name: messages.Cta.installButton }),
    ).not.toBeInTheDocument();
  });
});
