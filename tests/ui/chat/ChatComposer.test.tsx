import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';

vi.mock('@/ui/chat/photoProcess', () => ({
  processImageFile: vi.fn(),
  MAX_EDGE_PX: 1536,
}));

import { processImageFile } from '@/ui/chat/photoProcess';
import { ChatComposer } from '@/ui/chat/ChatComposer';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  // jsdom's URL lacks createObjectURL/revokeObjectURL; assign just those two
  // methods and delete them in afterEach rather than replacing the whole global.
  (URL as unknown as { createObjectURL: () => string }).createObjectURL = vi.fn(() => 'blob:preview');
  (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = vi.fn();
  fetchMock.mockReset();
  vi.mocked(processImageFile).mockReset().mockResolvedValue({
    blob: new Blob(['x'], { type: 'image/jpeg' }),
    width: 10,
    height: 10,
  });
  // jsdom never fires <video> loadedmetadata; force it + a duration getter so the clip
  // hook's duration probe resolves deterministically.
  vi.spyOn(HTMLMediaElement.prototype, 'duration', 'get').mockReturnValue(12);
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(function (this: HTMLMediaElement) {
    queueMicrotask(() => this.dispatchEvent(new Event('loadedmetadata')));
  });
});

afterEach(() => {
  delete (URL as unknown as { createObjectURL?: () => string }).createObjectURL;
  delete (URL as unknown as { revokeObjectURL?: () => void }).revokeObjectURL;
});

function setup(onSend = vi.fn(), busy = false) {
  const onDraftChange = vi.fn();
  render(wrap(
    <ChatComposer draft="" onDraftChange={onDraftChange} busy={busy} onSend={onSend} />,
  ));
  return { onSend, onDraftChange };
}

// fireEvent.change, not userEvent.upload: the input is display-hidden (opened via the
// camera-button menu), and userEvent refuses interaction with invisible elements.
async function pickFile(n = 1) {
  const input = screen.getByLabelText('Wybierz z galerii', { selector: 'input' }) as HTMLInputElement;
  const files = Array.from({ length: n }, (_, i) => new File(['raw'], `a${i}.jpg`, { type: 'image/jpeg' }));
  fireEvent.change(input, { target: { files } });
}

function pickClip(bytes = 1000) {
  const input = screen.getByLabelText('Dodaj nagranie', { selector: 'input' }) as HTMLInputElement;
  const file = new File([new Uint8Array(bytes)], 'clip.mp4', { type: 'video/mp4' });
  fireEvent.change(input, { target: { files: [file] } });
}

describe('ChatComposer photo attachments', () => {
  it('uploads on pick, shows the thumbnail, enables send for photo-only message', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b' }),
    });
    const { onSend } = setup();

    await pickFile();
    expect(await screen.findByAltText('Zdjęcie przesłane przez użytkownika')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/photos', expect.anything()));

    const send = screen.getByRole('button', { name: 'Wyślij' });
    await waitFor(() => expect(send).toBeEnabled());
    await userEvent.click(send);
    expect(onSend).toHaveBeenCalledWith('', ['0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b'], undefined);

    // clear() ran on send: the thumbnail strip is empty again.
    await waitFor(() =>
      expect(screen.queryByAltText('Zdjęcie przesłane przez użytkownika')).not.toBeInTheDocument(),
    );
  });

  it('caps at MAX_PHOTOS: picking 5 files shows too_many and keeps only 4 thumbnails', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ id: '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b' }),
    });
    setup();

    await pickFile(5);
    expect(await screen.findByRole('alert')).toHaveTextContent('Maksymalnie 4 zdjęcia');
    await waitFor(() =>
      expect(screen.getAllByAltText('Zdjęcie przesłane przez użytkownika')).toHaveLength(4),
    );
  });

  it('shows retry state on upload failure and removes the thumbnail', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({}) }); // upload fails
    setup();
    await pickFile();
    expect(await screen.findByText('Ponów')).toBeInTheDocument();
    // Send must stay disabled: no text, no ready photo.
    expect(screen.getByRole('button', { name: 'Wyślij' })).toBeDisabled();

    await userEvent.click(screen.getByLabelText('Usuń zdjęcie'));
    expect(screen.queryByAltText('Zdjęcie przesłane przez użytkownika')).not.toBeInTheDocument();
  });

  it('attach button opens a menu whose items trigger the matching hidden input', async () => {
    setup();
    const cameraInput = screen.getByLabelText('Zrób zdjęcie', { selector: 'input' }) as HTMLInputElement;
    const galleryInput = screen.getByLabelText('Wybierz z galerii', { selector: 'input' }) as HTMLInputElement;
    expect(cameraInput).toHaveAttribute('capture', 'environment');
    expect(galleryInput).toHaveAttribute('multiple');

    const cameraClick = vi.spyOn(cameraInput, 'click').mockImplementation(() => {});
    await userEvent.click(screen.getByRole('button', { name: 'Dodaj załącznik' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Zrób zdjęcie' }));
    expect(cameraClick).toHaveBeenCalled();
  });

  it('the unified attach menu also offers a video item (single attach control)', async () => {
    setup();
    // One attach trigger, not two — the video lives in the same menu as the photo sources.
    await userEvent.click(screen.getByRole('button', { name: 'Dodaj załącznik' }));
    expect(await screen.findByRole('menuitem', { name: 'Dodaj nagranie' })).toBeInTheDocument();
  });

  it('shows an alert when a file cannot be processed', async () => {
    vi.mocked(processImageFile).mockRejectedValueOnce(new Error('decode_failed'));
    setup();
    await pickFile();
    expect(await screen.findByRole('alert')).toHaveTextContent('Nie udało się przetworzyć zdjęcia');
  });
});

describe('ChatComposer placeholder', () => {
  it('shows the generic placeholder by default', () => {
    setup();
    expect(screen.getByPlaceholderText(messages.Chat.placeholder)).toBeInTheDocument();
  });

  it('shows a custom placeholder when provided (and not busy)', () => {
    render(wrap(
      <ChatComposer
        draft=""
        onDraftChange={vi.fn()}
        busy={false}
        onSend={vi.fn()}
        placeholder={messages.Chat.placeholderOnboarding}
      />,
    ));
    expect(screen.getByPlaceholderText(messages.Chat.placeholderOnboarding)).toBeInTheDocument();
  });

  it('shows the busy placeholder while locked, overriding a custom placeholder', () => {
    render(wrap(
      <ChatComposer
        draft=""
        onDraftChange={vi.fn()}
        busy={true}
        onSend={vi.fn()}
        placeholder={messages.Chat.placeholderOnboarding}
      />,
    ));
    const input = screen.getByPlaceholderText(messages.Chat.placeholderBusy);
    expect(input).toBeInTheDocument();
    expect(input).toBeDisabled();
    expect(input).toHaveClass('animate-pulse');
    expect(screen.queryByPlaceholderText(messages.Chat.placeholderOnboarding)).not.toBeInTheDocument();
  });
});

describe('ChatComposer clip attachment', () => {
  it('uploads a clip, shows the tile, and includes clipId on send', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'cl-1' }) });
    const { onSend } = setup();

    pickClip();
    // Clip thumbnail = a <video> labeled "Nagranie" (the clip's own first frame).
    expect(await screen.findByLabelText('Nagranie')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/clips', expect.anything()));

    const send = screen.getByRole('button', { name: 'Wyślij' });
    await waitFor(() => expect(send).toBeEnabled());
    await userEvent.click(send);
    expect(onSend).toHaveBeenCalledWith('', [], 'cl-1');

    // clear() ran on send: the clip tile is gone.
    await waitFor(() => expect(screen.queryByLabelText('Nagranie')).not.toBeInTheDocument());
  });

  it('rejects an over-long clip with a toast and no upload', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'duration', 'get').mockReturnValue(120);
    setup();
    pickClip();
    expect(await screen.findByRole('alert')).toHaveTextContent('Maksymalnie 90 sekund');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Nagranie')).not.toBeInTheDocument();
  });

  it('keeps Send disabled while a clip is uploading', async () => {
    // Never-resolving upload: the clip stays in the uploading state.
    fetchMock.mockReturnValueOnce(new Promise(() => {}));
    setup();
    pickClip();
    expect(await screen.findByLabelText('Nagranie')).toBeInTheDocument();
    // The uploading spinner is shown and Send stays disabled.
    expect(await screen.findByRole('status', { name: 'Przesyłam nagranie...' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Wyślij' })).toBeDisabled();
  });

  it('clip and photos are mutually exclusive: picking a clip clears photos', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ id: 'cl-1' }) });
    setup();

    await pickFile();
    expect(await screen.findByAltText('Zdjęcie przesłane przez użytkownika')).toBeInTheDocument();

    pickClip();
    // The clip tile appears and the photo thumbnail is dropped.
    expect(await screen.findByLabelText('Nagranie')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByAltText('Zdjęcie przesłane przez użytkownika')).not.toBeInTheDocument(),
    );
  });

  it('picking photos clears a pending clip (reverse exclusion)', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ id: 'cl-1' }) });
    setup();

    pickClip();
    expect(await screen.findByLabelText('Nagranie')).toBeInTheDocument();

    await pickFile();
    expect(await screen.findByAltText('Zdjęcie przesłane przez użytkownika')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByLabelText('Nagranie')).not.toBeInTheDocument());
  });

  it('routes a pasted video to the clip slot, not the photo path', async () => {
    // Regression (#1): a dropped/pasted video used to go down the photo path and be rejected
    // as "not a photo". onAddDropped must route video/* to the clip endpoint instead.
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'cl-paste' }) });
    setup();
    const input = screen.getByRole('textbox');
    const video = new File([new Uint8Array(1000)], 'v.mp4', { type: 'video/mp4' });
    fireEvent.paste(input, { clipboardData: { files: [video] } });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/clips', expect.anything()));
    expect(fetchMock).not.toHaveBeenCalledWith('/api/photos', expect.anything());
    expect(await screen.findByLabelText('Nagranie')).toBeInTheDocument();
  });

  it('routes a video with empty MIME (OS file drag) to the clip slot by extension', async () => {
    // Windows Explorer drags often report file.type === ''; extension fallback must catch it,
    // otherwise the video misroutes to the photo path and is rejected as "not a photo".
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'cl-ext' }) });
    setup();
    const input = screen.getByRole('textbox');
    const video = new File([new Uint8Array(1000)], 'PXL_123.mp4', { type: '' });
    fireEvent.paste(input, { clipboardData: { files: [video] } });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/clips', expect.anything()));
    expect(fetchMock).not.toHaveBeenCalledWith('/api/photos', expect.anything());
  });

  it('keeps Send disabled while streaming (busy)', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'cl-1' }) });
    render(wrap(<ChatComposer draft="" onDraftChange={vi.fn()} busy={true} onSend={vi.fn()} />));
    pickClip();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/clips', expect.anything()));
    expect(screen.getByRole('button', { name: 'Wyślij' })).toBeDisabled();
  });
});

describe('ChatComposer send button busy state', () => {
  it('shows a spinner in the send button while busy, and keeps it disabled', () => {
    render(wrap(<ChatComposer draft="hej" onDraftChange={vi.fn()} busy={true} onSend={vi.fn()} />));
    const send = screen.getByRole('button', { name: 'Wyślij' });
    expect(send).toBeDisabled();
    expect(send.querySelector('.animate-spin')).not.toBeNull();
  });

  it('shows no spinner in the send button when idle', () => {
    render(wrap(<ChatComposer draft="hej" onDraftChange={vi.fn()} busy={false} onSend={vi.fn()} />));
    const send = screen.getByRole('button', { name: 'Wyślij' });
    expect(send.querySelector('.animate-spin')).toBeNull();
  });
});
