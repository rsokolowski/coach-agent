import { describe, it, expect, vi, afterEach } from 'vitest';
import { useState } from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';

vi.mock('modern-screenshot', () => ({ domToBlob: vi.fn() }));

import { domToBlob } from 'modern-screenshot';
import { FeedbackModal } from '@/ui/feedback/FeedbackModal';

const t = messages.Feedback;

// Mimics the real parent (AccountMenu): a trigger that bumps an open token.
function Harness() {
  const [token, setToken] = useState(0);
  return (
    <NextIntlClientProvider locale="pl" messages={messages}>
      <button onClick={() => setToken((n) => n + 1)}>open-feedback</button>
      <FeedbackModal openToken={token} />
    </NextIntlClientProvider>
  );
}

const trigger = () => screen.getByRole('button', { name: 'open-feedback' });

function open() {
  fireEvent.click(trigger());
}

function openAndType(text: string) {
  open();
  fireEvent.change(screen.getByPlaceholderText(t.placeholder), { target: { value: text } });
}

afterEach(() => vi.unstubAllGlobals());

describe('FeedbackModal', () => {
  it('stays closed until the open token changes; closes on Zamknij', () => {
    render(<Harness />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    open();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Zamknij' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('submits text + metadata + screenshot, closes the dialog, shows thanks', async () => {
    const blob = new Blob(['png'], { type: 'image/png' });
    vi.mocked(domToBlob).mockResolvedValue(blob);
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    render(<Harness />);
    openAndType('za mały przycisk');
    fireEvent.click(screen.getByRole('button', { name: t.send }));

    // The dialog closes BEFORE capture so it is not in the screenshot.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await waitFor(() => expect(screen.getByText(t.thanks)).toBeInTheDocument());
    const fd = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as FormData;
    expect(fetchMock).toHaveBeenCalledWith('/api/feedback', expect.objectContaining({ method: 'POST' }));
    expect(fd.get('text')).toBe('za mały przycisk');
    expect(typeof fd.get('url')).toBe('string');
    expect(String(fd.get('viewport'))).toMatch(/^\d+x\d+$/);
    expect(fd.get('screenshot')).toBeInstanceOf(Blob);
  });

  it('still submits (screenshot omitted) when capture fails', async () => {
    vi.mocked(domToBlob).mockRejectedValue(new Error('boom'));
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    render(<Harness />);
    openAndType('bez zrzutu');
    fireEvent.click(screen.getByRole('button', { name: t.send }));

    await waitFor(() => expect(screen.getByText(t.thanks)).toBeInTheDocument());
    const fd = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as FormData;
    expect(fd.get('screenshot')).toBeNull();
  });

  it('drops an oversized screenshot and submits text-only', async () => {
    vi.mocked(domToBlob).mockResolvedValue(new Blob([new Uint8Array(4_500_001)]));
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    render(<Harness />);
    openAndType('za duży zrzut');
    fireEvent.click(screen.getByRole('button', { name: t.send }));

    await waitFor(() => expect(screen.getByText(t.thanks)).toBeInTheDocument());
    const fd = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as FormData;
    expect(fd.get('text')).toBe('za duży zrzut');
    expect(fd.get('screenshot')).toBeNull();
  });

  it('keeps focus in the textarea across consecutive keystrokes', () => {
    render(<Harness />);
    open();
    const textarea = screen.getByPlaceholderText(t.placeholder);
    textarea.focus();
    expect(document.activeElement).toBe(textarea);
    fireEvent.change(textarea, { target: { value: 'a' } });
    fireEvent.change(textarea, { target: { value: 'ab' } });
    expect(document.activeElement).toBe(textarea);
  });

  it('on POST failure reopens the dialog with the text preserved and an error', async () => {
    vi.mocked(domToBlob).mockResolvedValue(new Blob(['png']));
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500 })) as unknown as typeof fetch);

    render(<Harness />);
    openAndType('utracone?');
    fireEvent.click(screen.getByRole('button', { name: t.send }));

    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
    expect(screen.getByText(t.error)).toBeInTheDocument();
    expect(screen.getByPlaceholderText(t.placeholder)).toHaveValue('utracone?');
  });

  it('does not show a stale error when reopened', async () => {
    vi.mocked(domToBlob).mockResolvedValue(new Blob(['png']));
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500 })) as unknown as typeof fetch);

    render(<Harness />);
    openAndType('błąd');
    fireEvent.click(screen.getByRole('button', { name: t.send }));

    await waitFor(() => expect(screen.getByText(t.error)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Zamknij' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    open();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.queryByText(t.error)).not.toBeInTheDocument();
  });

  it('guards against double-submit while a send is in flight', async () => {
    vi.mocked(domToBlob).mockImplementation(
      () => new Promise((r) => setTimeout(() => r(new Blob(['png'])), 0)),
    );
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    render(<Harness />);
    openAndType('podwójny klik');
    const send = screen.getByRole('button', { name: t.send });
    fireEvent.click(send);
    fireEvent.click(send); // dialog already closed, but second click must be a no-op

    await waitFor(() => expect(screen.getByText(t.thanks)).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not reopen the dialog when the open token changes mid-send', async () => {
    let release!: () => void;
    let captureStarted!: () => void;
    const started = new Promise<void>((r) => (captureStarted = r));
    vi.mocked(domToBlob).mockImplementation(() => {
      captureStarted();
      return new Promise((r) => (release = () => r(new Blob(['png']))));
    });
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    render(<Harness />);
    openAndType('wyścig');
    fireEvent.click(screen.getByRole('button', { name: t.send }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await act(async () => {
      await started;
    });

    // Capture is in flight: bumping the open token must not reopen the dialog.
    open();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await act(async () => {
      release();
    });
    await waitFor(() => expect(screen.getByText(t.thanks)).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('auto-dismisses the thanks toast after 3 seconds', async () => {
    vi.mocked(domToBlob).mockResolvedValue(new Blob(['png']));
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })) as unknown as typeof fetch);

    render(<Harness />);
    openAndType('podziękuj');
    fireEvent.click(screen.getByRole('button', { name: t.send }));

    await waitFor(() => expect(screen.getByText(t.thanks)).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByText(t.thanks)).not.toBeInTheDocument(), {
      timeout: 4000,
    });
  });
});
