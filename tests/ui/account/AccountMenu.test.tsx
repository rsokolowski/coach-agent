import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';
import { AccountMenu } from '@/ui/account/AccountMenu';

vi.mock('modern-screenshot', () => ({ domToBlob: vi.fn() }));

// The install menu item reads these as live functions; mock the module and flip return values
// per test. `onInstallChange` returns a real unsubscribe so the effect cleanup is a no-op.
const installMocks = vi.hoisted(() => ({
  isMobile: vi.fn(() => true),
  isStandalone: vi.fn(() => false),
  isIosSafari: vi.fn(() => false),
  hasDeferredPrompt: vi.fn(() => false),
  promptInstall: vi.fn(() => Promise.resolve()),
}));

vi.mock('@/lib/isMobile', () => ({ isMobile: installMocks.isMobile }));
vi.mock('@/ui/pwa/installPrompt', () => ({
  isStandalone: installMocks.isStandalone,
  isIosSafari: installMocks.isIosSafari,
  hasDeferredPrompt: installMocks.hasDeferredPrompt,
  promptInstall: installMocks.promptInstall,
  onInstallChange: () => () => {},
}));

const a = messages.Account;
const f = messages.Feedback;

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

type U = { name: string | null; email: string | null; image: string | null };
const baseUser: U = { name: 'Jan Kowalski', email: 'jan@example.test', image: null };

function renderMenu(user: U = baseUser, logoutAction = vi.fn(), deleteAccountAction = vi.fn()) {
  render(
    wrap(
      <AccountMenu user={user} logoutAction={logoutAction} deleteAccountAction={deleteAccountAction} />,
    ),
  );
  return logoutAction;
}

const triggerBtn = () => screen.getByRole('button', { name: a.menuLabel });

beforeEach(() => {
  // Default: desktop / not installable, so the install item is hidden unless a test opts in.
  installMocks.isMobile.mockReturnValue(true);
  installMocks.isStandalone.mockReturnValue(false);
  installMocks.isIosSafari.mockReturnValue(false);
  installMocks.hasDeferredPrompt.mockReturnValue(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('AccountMenu', () => {
  it('renders the Google photo as the avatar when present', () => {
    renderMenu({ ...baseUser, image: 'https://lh3.googleusercontent.com/a/photo' });
    const img = triggerBtn().querySelector('img');
    expect(img).not.toBeNull();
    expect(img).toHaveAttribute('src', 'https://lh3.googleusercontent.com/a/photo');
  });

  it('falls back to an initial when there is no photo', () => {
    renderMenu(); // name "Jan Kowalski", no image
    expect(triggerBtn().querySelector('img')).toBeNull();
    expect(triggerBtn()).toHaveTextContent('J');
  });

  it('falls back to the email initial when there is no name or photo', () => {
    renderMenu({ name: null, email: 'zoe@example.test', image: null });
    expect(triggerBtn()).toHaveTextContent('Z');
  });

  it('is closed initially and toggles on the avatar with aria-expanded', () => {
    renderMenu();
    expect(triggerBtn()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    fireEvent.click(triggerBtn());
    expect(triggerBtn()).toHaveAttribute('aria-expanded', 'true');
    const menu = screen.getByRole('menu');
    expect(menu).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: a.about })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: a.feedback })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: a.logout })).toBeInTheDocument();
  });

  it('closes the menu on Escape', () => {
    renderMenu();
    fireEvent.click(triggerBtn());
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('closes the menu on an outside click', () => {
    renderMenu();
    fireEvent.click(triggerBtn());
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('opens "O mnie" and closes the menu', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ notes: 'notatka', basics: {}, updatedAt: null }) })) as unknown as typeof fetch,
    );
    renderMenu();
    fireEvent.click(triggerBtn());
    fireEvent.click(screen.getByRole('menuitem', { name: a.about }));

    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(await screen.findByText('notatka')).toBeInTheDocument();
  });

  it('opens the feedback form and closes the menu', () => {
    renderMenu();
    fireEvent.click(triggerBtn());
    fireEvent.click(screen.getByRole('menuitem', { name: a.feedback }));

    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(f.placeholder)).toBeInTheDocument();
  });

  it('invokes the logout action when "Wyloguj się" is chosen', () => {
    const logoutAction = renderMenu();
    fireEvent.click(triggerBtn());
    fireEvent.click(screen.getByRole('menuitem', { name: a.logout }));
    expect(logoutAction).toHaveBeenCalledTimes(1);
  });

  it('opens the delete-account modal and gates the button on the confirm word', () => {
    renderMenu();
    fireEvent.click(triggerBtn());
    fireEvent.click(screen.getByRole('menuitem', { name: a.deleteAccount }));

    // Menu closes; the confirm modal appears with a disabled destructive button.
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    const submit = screen.getByRole('button', { name: a.deleteButton });
    expect(submit).toBeDisabled();

    // Wrong text keeps it disabled; the exact confirm word arms it.
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'nope' } });
    expect(submit).toBeDisabled();
    fireEvent.change(input, { target: { value: a.deleteConfirmWord } });
    expect(submit).toBeEnabled();
  });

  describe('install app item', () => {
    it('shows the install item on mobile when the deferred prompt is captured', async () => {
      installMocks.hasDeferredPrompt.mockReturnValue(true);
      renderMenu();
      fireEvent.click(triggerBtn());
      expect(
        await screen.findByRole('menuitem', { name: a.install }),
      ).toBeInTheDocument();
    });

    it('triggers the native install prompt when the install item is clicked', async () => {
      installMocks.hasDeferredPrompt.mockReturnValue(true);
      renderMenu();
      fireEvent.click(triggerBtn());
      fireEvent.click(await screen.findByRole('menuitem', { name: a.install }));
      await waitFor(() => expect(installMocks.promptInstall).toHaveBeenCalledTimes(1));
    });

    it('shows the install item on iOS Safari (no deferred prompt)', async () => {
      installMocks.hasDeferredPrompt.mockReturnValue(false);
      installMocks.isIosSafari.mockReturnValue(true);
      renderMenu();
      fireEvent.click(triggerBtn());
      expect(
        await screen.findByRole('menuitem', { name: a.install }),
      ).toBeInTheDocument();
    });

    it('reveals the iOS instructions inline when the install item is clicked on iOS', async () => {
      installMocks.hasDeferredPrompt.mockReturnValue(false);
      installMocks.isIosSafari.mockReturnValue(true);
      renderMenu();
      fireEvent.click(triggerBtn());
      fireEvent.click(await screen.findByRole('menuitem', { name: a.install }));
      expect(screen.getByText(messages.Cta.installIos)).toBeInTheDocument();
      expect(installMocks.promptInstall).not.toHaveBeenCalled();
    });

    it('hides the install item on desktop (not mobile)', () => {
      installMocks.isMobile.mockReturnValue(false);
      installMocks.hasDeferredPrompt.mockReturnValue(true);
      renderMenu();
      fireEvent.click(triggerBtn());
      expect(screen.queryByRole('menuitem', { name: a.install })).not.toBeInTheDocument();
    });

    it('hides the install item when already installed (standalone)', () => {
      installMocks.isStandalone.mockReturnValue(true);
      installMocks.hasDeferredPrompt.mockReturnValue(true);
      renderMenu();
      fireEvent.click(triggerBtn());
      expect(screen.queryByRole('menuitem', { name: a.install })).not.toBeInTheDocument();
    });

    it('hides the install item on mobile non-iOS before the event is captured', () => {
      installMocks.hasDeferredPrompt.mockReturnValue(false);
      installMocks.isIosSafari.mockReturnValue(false);
      renderMenu();
      fireEvent.click(triggerBtn());
      expect(screen.queryByRole('menuitem', { name: a.install })).not.toBeInTheDocument();
    });
  });
});
