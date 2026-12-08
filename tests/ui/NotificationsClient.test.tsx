import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { NotificationsClient } from '@/ui/notifications/NotificationsClient';

function renderClient(props: { vapidPublicKey: string | null; initiallyEnabled: boolean }) {
  return render(
    <NextIntlClientProvider locale="pl" messages={messages}>
      <NotificationsClient {...props} />
    </NextIntlClientProvider>,
  );
}

// jsdom lacks the Push APIs, so the component's feature-detect effect sets
// `supported = false` and renders the unsupported message. Stub the globals the
// effect probes so the enable-button path becomes reachable.
function stubPushApis() {
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { ready: Promise.resolve({}) },
  });
  vi.stubGlobal('PushManager', function PushManager() {});
  vi.stubGlobal('Notification', { requestPermission: vi.fn() });
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }));
}

describe('NotificationsClient', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    if ('serviceWorker' in navigator) {
      delete (navigator as unknown as Record<string, unknown>).serviceWorker;
    }
  });

  it('shows the description and the enable button when configured', async () => {
    stubPushApis();
    renderClient({ vapidPublicKey: 'pub', initiallyEnabled: false });
    expect(screen.getByText(messages.Notifications.description)).toBeDefined();
    expect(await screen.findByRole('button', { name: messages.Notifications.enable })).toBeDefined();
  });

  it('shows the not-configured message when no VAPID key', () => {
    renderClient({ vapidPublicKey: null, initiallyEnabled: false });
    expect(screen.getByText(messages.Notifications.notConfigured)).toBeDefined();
  });
});
