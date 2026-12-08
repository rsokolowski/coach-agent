import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';

// The notify branch reads capability via these functions, so mock the module and flip
// return values per test. enablePush is asserted on directly.
type EnablePushResult = 'granted' | 'denied' | 'unsupported' | 'needs_ios_install' | 'error';
const mocks = vi.hoisted(() => ({
  // Typed to the full result union so tests can drive a failed attempt (e.g. 'denied').
  enablePush: vi.fn<() => Promise<EnablePushResult>>(() => Promise.resolve('granted')),
  pushSupported: vi.fn(() => true),
  needsIosInstall: vi.fn(() => false),
}));

vi.mock('@/ui/notifications/enablePush', () => ({
  enablePush: mocks.enablePush,
  pushSupported: mocks.pushSupported,
  needsIosInstall: mocks.needsIosInstall,
}));

// Next's <Link> renders a plain <a> under test; stub it to avoid pulling the router.
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import { CtaCard } from '@/ui/chat/CtaCard';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

// Stub navigator.serviceWorker.ready → a registration whose getSubscription() we control,
// plus fetch for the mute POST.
function stubServiceWorker(subscription: unknown) {
  const getSubscription = vi.fn().mockResolvedValue(subscription);
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { ready: Promise.resolve({ pushManager: { getSubscription } }) },
  });
  return { getSubscription };
}

beforeEach(() => {
  mocks.pushSupported.mockReturnValue(true);
  mocks.needsIosInstall.mockReturnValue(false);
  mocks.enablePush.mockResolvedValue('granted');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  delete (navigator as unknown as Record<string, unknown>).serviceWorker;
});

describe('CtaCard enable_notifications branch', () => {
  it('renders the enable button when supported, not subscribed, and not iOS-install', async () => {
    stubServiceWorker(null);
    render(wrap(<CtaCard cta="enable_notifications" vapidPublicKey="BIt_key" />));

    expect(
      await screen.findByRole('button', { name: messages.Cta.notifyButton }),
    ).toBeInTheDocument();
    expect(screen.getByText(messages.Cta.notifyTitle)).toBeInTheDocument();
  });

  it('clicking enable calls enablePush(vapidPublicKey) and on granted swaps to the enabled text with a /notifications link', async () => {
    stubServiceWorker(null);
    render(wrap(<CtaCard cta="enable_notifications" vapidPublicKey="BIt_key" />));

    const btn = await screen.findByRole('button', { name: messages.Cta.notifyButton });
    fireEvent.click(btn);

    await waitFor(() => expect(mocks.enablePush).toHaveBeenCalledWith('BIt_key'));
    expect(await screen.findByText(messages.Cta.notifyEnabled)).toBeInTheDocument();
    const link = screen.getByRole('link');
    expect(link).toHaveAttribute('href', '/notifications');
  });

  it('hides the button once the subscription resolves to an existing subscription', async () => {
    // Start un-subscribed so the button is genuinely shown, then prove it DISAPPEARS when the
    // probe resolves to a subscription. Two getSubscription calls (StrictMode-safe) let us flip
    // the resolved value between the first render's probe and a forced re-probe — distinguishing
    // "subscribed → hidden" from "stuck loading → hidden" (both of which render nothing).
    let sub: unknown = null;
    const getSubscription = vi.fn().mockImplementation(() => Promise.resolve(sub));
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { ready: Promise.resolve({ pushManager: { getSubscription } }) },
    });

    const { rerender } = render(
      wrap(<CtaCard cta="enable_notifications" vapidPublicKey="BIt_key" />),
    );
    // Button is present while un-subscribed — proves the loading/un-subscribed path actually renders it.
    expect(
      await screen.findByRole('button', { name: messages.Cta.notifyButton }),
    ).toBeInTheDocument();

    // Now flip to subscribed and re-mount with a fresh key so the effect re-probes.
    sub = { endpoint: 'https://push.example/abc' };
    rerender(wrap(<CtaCard cta="enable_notifications" vapidPublicKey="BIt_key2" />));

    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: messages.Cta.notifyButton }),
      ).not.toBeInTheDocument(),
    );
  });

  it('renders nothing on a single subscribed render', async () => {
    const { getSubscription } = stubServiceWorker({ endpoint: 'https://push.example/abc' });
    const { container } = render(
      wrap(<CtaCard cta="enable_notifications" vapidPublicKey="BIt_key" />),
    );

    await waitFor(() => expect(getSubscription).toHaveBeenCalled());
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: messages.Cta.notifyButton }),
      ).not.toBeInTheDocument(),
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing and skips the subscription probe when vapidPublicKey is empty', async () => {
    const { getSubscription } = stubServiceWorker(null);
    const { container } = render(
      wrap(<CtaCard cta="enable_notifications" vapidPublicKey="" />),
    );
    expect(container).toBeEmptyDOMElement();
    // The empty-key guard must short-circuit the effect — never probing the subscription —
    // which is what distinguishes "empty-key hide" from the loading-null hide. Give any
    // (incorrectly-scheduled) probe a chance to run before asserting it didn't.
    await Promise.resolve();
    expect(getSubscription).not.toHaveBeenCalled();
  });

  it('shows the iOS-install hint (no button) when needsIosInstall', async () => {
    mocks.needsIosInstall.mockReturnValue(true);
    stubServiceWorker(null);
    render(wrap(<CtaCard cta="enable_notifications" vapidPublicKey="BIt_key" />));

    expect(await screen.findByText(messages.Cta.notifyIosInstall)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: messages.Cta.notifyButton }),
    ).not.toBeInTheDocument();
  });

  it('dismissing the idle card POSTs /api/cta/mute and hides the card', async () => {
    stubServiceWorker(null);
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    render(wrap(<CtaCard cta="enable_notifications" vapidPublicKey="BIt_key" />));

    await screen.findByRole('button', { name: messages.Cta.notifyButton });
    fireEvent.click(screen.getByRole('button', { name: messages.Cta.dismiss }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/cta/mute');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ kind: 'enable_notifications' });
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: messages.Cta.notifyButton }),
      ).not.toBeInTheDocument(),
    );
  });

  // FIX 1: a server-muted message still carries cta='enable_notifications' in metadata, so on
  // reload the card must self-suppress on the server mute flag — never re-render the offer.
  it('renders nothing when notifyMuted, even if supported and not subscribed', async () => {
    stubServiceWorker(null);
    const { container } = render(
      wrap(<CtaCard cta="enable_notifications" vapidPublicKey="BIt_key" notifyMuted />),
    );
    // Give the subscription probe a chance to resolve; the card must still be empty.
    await Promise.resolve();
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: messages.Cta.notifyButton }),
      ).not.toBeInTheDocument(),
    );
    expect(container).toBeEmptyDOMElement();
  });

  // FIX 2: dismissing a FAILED attempt (denied/error/unsupported state) must hide locally only —
  // NOT POST /api/cta/mute — so a user who later fixes browser permissions is re-offered.
  it('dismissing the denied/error card hides WITHOUT POSTing /api/cta/mute', async () => {
    stubServiceWorker(null);
    mocks.enablePush.mockResolvedValue('denied');
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    render(wrap(<CtaCard cta="enable_notifications" vapidPublicKey="BIt_key" />));

    // Drive into the denied state via the enable button.
    fireEvent.click(await screen.findByRole('button', { name: messages.Cta.notifyButton }));
    await screen.findByText(messages.Notifications.denied);

    // The error-state ✕ should NOT mute.
    fireEvent.click(screen.getByRole('button', { name: messages.Cta.dismiss }));
    await waitFor(() =>
      expect(screen.queryByText(messages.Notifications.denied)).not.toBeInTheDocument(),
    );
    expect(
      fetchMock.mock.calls.some(([url]) => url === '/api/cta/mute'),
    ).toBe(false);
  });
});
