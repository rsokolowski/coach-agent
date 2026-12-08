import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/../messages/pl.json';

vi.mock('@/ui/chat/photoProcess', () => ({
  processImageFile: vi.fn(),
  MAX_EDGE_PX: 1536,
}));

import { processImageFile } from '@/ui/chat/photoProcess';
import { StructuredForm } from '@/ui/chat/StructuredForm';

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="pl" messages={messages}>
    {ui}
  </NextIntlClientProvider>
);

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  (URL as unknown as { createObjectURL: () => string }).createObjectURL = vi.fn(() => 'blob:preview');
  (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = vi.fn();
  fetchMock.mockReset();
  vi.mocked(processImageFile).mockReset().mockResolvedValue({
    blob: new Blob(['x'], { type: 'image/jpeg' }),
    width: 10,
    height: 10,
  });
});

afterEach(() => {
  delete (URL as unknown as { createObjectURL?: () => string }).createObjectURL;
  delete (URL as unknown as { revokeObjectURL?: () => void }).revokeObjectURL;
});

const submitBtn = () => screen.getByRole('button', { name: 'Wyślij odpowiedzi' });

describe('StructuredForm', () => {
  it('renders a single_select with options and submits the picked value', async () => {
    const onSubmit = vi.fn();
    render(
      wrap(
        <StructuredForm
          form={{
            questions: [
              {
                type: 'single_select',
                key: 'felt',
                question: 'Jak czułeś?',
                options: [
                  { value: 'great', label: 'Super' },
                  { value: 'good', label: 'Dobrze' },
                ],
              },
            ],
          }}
          onSubmit={onSubmit}
        />,
      ),
    );

    expect(screen.getByText('Jak czułeś?')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Super'));
    fireEvent.click(submitBtn());

    expect(onSubmit).toHaveBeenCalledWith({ felt: { value: 'great', note: undefined } }, []);
  });

  it('captures notes when the user expands the note input', async () => {
    const onSubmit = vi.fn();
    render(
      wrap(
        <StructuredForm
          form={{
            questions: [{ type: 'boolean', key: 'ready', question: 'Gotowy?' }],
          }}
          onSubmit={onSubmit}
        />,
      ),
    );

    fireEvent.click(screen.getByLabelText('tak'));
    fireEvent.click(screen.getByText('+ dodaj notatkę'));
    fireEvent.change(screen.getByPlaceholderText('Notatka...'), { target: { value: 'lekko śpiący' } });
    fireEvent.click(submitBtn());

    expect(onSubmit).toHaveBeenCalledWith({ ready: { value: true, note: 'lekko śpiący' } }, []);
  });

  // Regression: an untouched question used to be submitted as `{ value: undefined }`,
  // which JSON.stringify drops from the payload, failing the server's required
  // `formAnswers[].value` schema -> 400. Untouched questions must be omitted entirely.
  it('omits untouched questions instead of sending undefined values', async () => {
    const onSubmit = vi.fn();
    render(
      wrap(
        <StructuredForm
          form={{
            questions: [
              { type: 'text', key: 'goal', question: 'Cel?', placeholder: 'cel' },
              { type: 'text', key: 'skipped', question: 'Pomiń?', placeholder: 'pomin' },
            ],
          }}
          onSubmit={onSubmit}
        />,
      ),
    );

    fireEvent.change(screen.getByPlaceholderText('cel'), { target: { value: 'chcę 80kg' } });
    fireEvent.click(submitBtn());

    expect(onSubmit).toHaveBeenCalledWith({ goal: { value: 'chcę 80kg', note: undefined } }, []);
    const answers = onSubmit.mock.calls[0]![0] as Record<string, unknown>;
    expect(answers).not.toHaveProperty('skipped');
  });

  // (D2) Submitting a form with nothing filled used to silently no-op. The submit button
  // must stay disabled until at least one answer is provided, then enable.
  it('disables submit until an answer is provided, then enables it', () => {
    render(
      wrap(
        <StructuredForm
          form={{
            questions: [
              {
                type: 'single_select',
                key: 'felt',
                question: 'Jak czułeś?',
                options: [
                  { value: 'great', label: 'Super' },
                  { value: 'good', label: 'Dobrze' },
                ],
              },
            ],
          }}
          onSubmit={vi.fn()}
        />,
      ),
    );

    expect(submitBtn()).toBeDisabled();
    fireEvent.click(screen.getByLabelText('Super'));
    expect(submitBtn()).toBeEnabled();
  });

  it('enables submit once a text question is filled (and disables again when cleared)', () => {
    render(
      wrap(
        <StructuredForm
          form={{ questions: [{ type: 'text', key: 'goal', question: 'Cel?', placeholder: 'cel' }] }}
          onSubmit={vi.fn()}
        />,
      ),
    );

    expect(submitBtn()).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText('cel'), { target: { value: 'chcę 80kg' } });
    expect(submitBtn()).toBeEnabled();
    fireEvent.change(screen.getByPlaceholderText('cel'), { target: { value: '' } });
    expect(submitBtn()).toBeDisabled();
  });

  it('enables submit once a photo is attached (photo-only form)', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b' }),
    });
    render(
      wrap(
        <StructuredForm
          form={{ questions: [{ type: 'photo', key: 'space', question: 'Wyślij zdjęcie miejsca' }] }}
          onSubmit={vi.fn()}
        />,
      ),
    );

    expect(submitBtn()).toBeDisabled();
    const input = screen.getByLabelText('Wybierz z galerii', { selector: 'input' }) as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(['raw'], 'a.jpg', { type: 'image/jpeg' })] },
    });
    expect(await screen.findByAltText('Zdjęcie przesłane przez użytkownika')).toBeInTheDocument();
    expect(submitBtn()).toBeEnabled();
  });

  it('renders an attach button for a photo question', () => {
    render(
      wrap(
        <StructuredForm
          form={{ questions: [{ type: 'photo', key: 'space', question: 'Wyślij zdjęcie miejsca' }] }}
          onSubmit={vi.fn()}
        />,
      ),
    );

    expect(screen.getByText('Wyślij zdjęcie miejsca')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Dodaj zdjęcie' })).toBeInTheDocument();
  });

  // Parity with the chat composer: the photo question must offer a direct camera
  // capture (the `capture` input mobile browsers open as the camera) alongside the
  // gallery picker, via the same menu.
  it('photo question offers a camera-capture input and a gallery input via a menu', async () => {
    render(
      wrap(
        <StructuredForm
          form={{ questions: [{ type: 'photo', key: 'space', question: 'Wyślij zdjęcie miejsca' }] }}
          onSubmit={vi.fn()}
        />,
      ),
    );

    const cameraInput = screen.getByLabelText('Zrób zdjęcie', { selector: 'input' }) as HTMLInputElement;
    const galleryInput = screen.getByLabelText('Wybierz z galerii', { selector: 'input' }) as HTMLInputElement;
    expect(cameraInput).toHaveAttribute('capture', 'environment');
    expect(galleryInput).toHaveAttribute('multiple');

    const cameraClick = vi.spyOn(cameraInput, 'click').mockImplementation(() => {});
    await userEvent.click(screen.getByRole('button', { name: 'Dodaj zdjęcie' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Zrób zdjęcie' }));
    expect(cameraClick).toHaveBeenCalled();
  });

  it('submits attached photo ids for a photo question (no answer text)', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b' }),
    });
    const onSubmit = vi.fn();
    render(
      wrap(
        <StructuredForm
          form={{ questions: [{ type: 'photo', key: 'space', question: 'Wyślij zdjęcie miejsca' }] }}
          onSubmit={onSubmit}
        />,
      ),
    );

    const input = screen.getByLabelText('Wybierz z galerii', { selector: 'input' }) as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(['raw'], 'a.jpg', { type: 'image/jpeg' })] },
    });

    // Wait for the upload to resolve: the thumbnail appears once status flips to ready.
    expect(await screen.findByAltText('Zdjęcie przesłane przez użytkownika')).toBeInTheDocument();
    await userEvent.click(submitBtn());

    expect(onSubmit).toHaveBeenCalledWith({}, ['0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b']);
  });

  // A number question with a model-supplied `default` renders that default as the input
  // value; it must also be seeded into `answers` so the displayed default is submittable —
  // otherwise a single-question form dead-ends with a disabled submit and, if forced, sends
  // nothing for that key.
  it('submits the displayed default for a number question with a default (submit enabled at mount)', () => {
    const onSubmit = vi.fn();
    render(
      wrap(
        <StructuredForm
          form={{
            questions: [
              { type: 'number', key: 'reps', question: 'Ile powtórzeń?', default: 8 },
            ],
          }}
          onSubmit={onSubmit}
        />,
      ),
    );

    expect(submitBtn()).toBeEnabled();
    fireEvent.click(submitBtn());
    expect(onSubmit).toHaveBeenCalledWith({ reps: { value: 8, note: undefined } }, []);
  });

  it('lets a user edit override a number default before submit', () => {
    const onSubmit = vi.fn();
    render(
      wrap(
        <StructuredForm
          form={{
            questions: [
              { type: 'number', key: 'reps', question: 'Ile powtórzeń?', default: 8 },
            ],
          }}
          onSubmit={onSubmit}
        />,
      ),
    );

    fireEvent.change(screen.getByLabelText('Ile powtórzeń?'), { target: { value: '12' } });
    fireEvent.click(submitBtn());
    expect(onSubmit).toHaveBeenCalledWith({ reps: { value: 12, note: undefined } }, []);
  });

  it('keeps submit disabled for a number question without a default', () => {
    render(
      wrap(
        <StructuredForm
          form={{ questions: [{ type: 'number', key: 'reps', question: 'Ile powtórzeń?' }] }}
          onSubmit={vi.fn()}
        />,
      ),
    );

    expect(submitBtn()).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Ile powtórzeń?'), { target: { value: '5' } });
    expect(submitBtn()).toBeEnabled();
  });

  // Clearing a defaulted number input must actually clear the DISPLAY too. A `?? q.default`
  // fallback in the input's value expression used to snap the display back to the default
  // while `answers` held undefined — the user saw "8" yet submit() omitted the key (and a
  // single-question form's submit disabled while showing a value).
  it('clearing a defaulted number input clears the display and disables submit', () => {
    render(
      wrap(
        <StructuredForm
          form={{
            questions: [
              { type: 'number', key: 'reps', question: 'Ile powtórzeń?', default: 8 },
            ],
          }}
          onSubmit={vi.fn()}
        />,
      ),
    );

    const input = screen.getByLabelText('Ile powtórzeń?') as HTMLInputElement;
    expect(input.value).toBe('8');
    fireEvent.change(input, { target: { value: '' } });
    expect(input.value).toBe('');
    expect(submitBtn()).toBeDisabled();
  });

  // Pins the falsy-zero edge: `default: 0` must seed (the checks are `!== undefined`,
  // not truthiness), so a zero default renders AND submits.
  it('seeds and submits a number default of 0', () => {
    const onSubmit = vi.fn();
    render(
      wrap(
        <StructuredForm
          form={{
            questions: [
              { type: 'number', key: 'pain', question: 'Poziom bólu?', default: 0 },
            ],
          }}
          onSubmit={onSubmit}
        />,
      ),
    );

    expect((screen.getByLabelText('Poziom bólu?') as HTMLInputElement).value).toBe('0');
    expect(submitBtn()).toBeEnabled();
    fireEvent.click(submitBtn());
    expect(onSubmit).toHaveBeenCalledWith({ pain: { value: 0, note: undefined } }, []);
  });

  // The form unmounts on every successful submit; its attachment previews must be
  // revoked then, or each photo-form submission leaks blob: object URLs.
  it('revokes attached preview URLs when the form unmounts', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: '0d9c8f9a-3a51-4d9e-8a2b-1c2d3e4f5a6b' }),
    });
    const { unmount } = render(
      wrap(
        <StructuredForm
          form={{ questions: [{ type: 'photo', key: 'space', question: 'Wyślij zdjęcie miejsca' }] }}
          onSubmit={vi.fn()}
        />,
      ),
    );

    const input = screen.getByLabelText('Wybierz z galerii', { selector: 'input' }) as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(['raw'], 'a.jpg', { type: 'image/jpeg' })] },
    });
    expect(await screen.findByAltText('Zdjęcie przesłane przez użytkownika')).toBeInTheDocument();

    unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview');
  });
});
