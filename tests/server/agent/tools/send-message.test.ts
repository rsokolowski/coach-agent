import { describe, it, expect } from 'vitest';
import { SendUserMessageInput, StructuredFormSchema, sendUserMessageTool } from '@/server/agent/tools/send-message';

describe('SendUserMessageInput', () => {
  it('accepts a plain text message', () => {
    expect(SendUserMessageInput.safeParse({ text: 'Cześć', has_form: false }).success).toBe(true);
  });
  it('rejects an empty text', () => {
    expect(SendUserMessageInput.safeParse({ text: '', has_form: false }).success).toBe(false);
  });
  it('accepts a valid single_select form', () => {
    const r = SendUserMessageInput.safeParse({
      text: 'Pytanie:',
      has_form: true,
      form: { questions: [{ type: 'single_select', key: 'mood', question: 'Jak?', options: [{ value: 'g', label: 'Dobrze' }] }] },
    });
    expect(r.success).toBe(true);
  });
  it('rejects a single_select with no options', () => {
    const r = StructuredFormSchema.safeParse({ questions: [{ type: 'single_select', key: 'm', question: 'q', options: [] }] });
    expect(r.success).toBe(false);
  });
  it('rejects an unknown question type', () => {
    const r = StructuredFormSchema.safeParse({ questions: [{ type: 'slider', key: 'm', question: 'q' }] });
    expect(r.success).toBe(false);
  });

  // F6: a stray/unknown key on a question (e.g. `optional: true`) used to hard-fail the whole
  // form (a "Błąd" chip). The question schemas now STRIP unknown keys instead of rejecting.
  it('tolerates an unknown key on a question (strips it) instead of rejecting (F6)', () => {
    const r = StructuredFormSchema.safeParse({
      questions: [
        { type: 'single_select', key: 'mood', question: 'Jak?', options: [{ value: 'g', label: 'Dobrze' }], optional: true },
      ],
    });
    expect(r.success).toBe(true);
    if (r.success) {
      // the stray key is dropped, not carried into the rendered form
      expect('optional' in r.data.questions[0]!).toBe(false);
    }
  });

  it('tolerates an unknown key on a number question too (F6)', () => {
    const r = StructuredFormSchema.safeParse({
      questions: [{ type: 'number', key: 'w', question: 'Waga?', unit: 'kg', required: false }],
    });
    expect(r.success).toBe(true);
  });
  it('rejects a form with an empty questions array', () => {
    expect(StructuredFormSchema.safeParse({ questions: [] }).success).toBe(false);
  });
  it('accepts every question kind', () => {
    const r = StructuredFormSchema.safeParse({ questions: [
      { type: 'multi_select', key: 'a', question: 'q', options: [{ value: 'x', label: 'X' }], min: 1 },
      { type: 'number', key: 'b', question: 'q', unit: 'kg', min: 0, max: 200, step: 1, default: 80 },
      { type: 'text', key: 'c', question: 'q', placeholder: 'p', multiline: true },
      { type: 'date', key: 'd', question: 'q' },
      { type: 'boolean', key: 'e', question: 'q' },
      { type: 'photo', key: 'f', question: 'q' },
    ] });
    expect(r.success).toBe(true);
  });
  it('is registered as a tool named send_user_message with a required text param', () => {
    expect(sendUserMessageTool.name).toBe('send_user_message');
    expect(sendUserMessageTool.parameters.required).toContain('text');
  });

  // ---- has_form contract (fix #4) ----

  it('requires has_form', () => {
    const r = SendUserMessageInput.safeParse({ text: 'Cześć' });
    expect(r.success).toBe(false);
  });

  it('accepts has_form=false with no form', () => {
    const r = SendUserMessageInput.safeParse({ text: 'Cześć', has_form: false });
    expect(r.success).toBe(true);
  });

  it('rejects has_form=true with no form, with a clear message', () => {
    const r = SendUserMessageInput.safeParse({ text: 'Wypełnij formularz:', has_form: true });
    expect(r.success).toBe(false);
    if (!r.success) {
      const msg = r.error.issues.map((i) => i.message).join(' ');
      expect(msg).toContain('has_form is true but no form was provided');
    }
  });

  it('rejects has_form=true with an empty form, with a clear message', () => {
    const r = SendUserMessageInput.safeParse({ text: 'q', has_form: true, form: { questions: [] } });
    expect(r.success).toBe(false);
  });

  it('rejects has_form=false with a form attached, with a clear message', () => {
    const r = SendUserMessageInput.safeParse({
      text: 'Plain reply',
      has_form: false,
      form: { questions: [{ type: 'boolean', key: 'ok', question: 'OK?' }] },
    });
    expect(r.success).toBe(false);
    if (!r.success) {
      const msg = r.error.issues.map((i) => i.message).join(' ');
      expect(msg).toContain('has_form is false but a form was provided');
    }
  });

  it('accepts has_form=true with a non-empty form', () => {
    const r = SendUserMessageInput.safeParse({
      text: 'Pytanie:',
      has_form: true,
      form: { questions: [{ type: 'boolean', key: 'ok', question: 'OK?' }] },
    });
    expect(r.success).toBe(true);
  });

  it('exposes has_form as a required tool param', () => {
    expect(sendUserMessageTool.parameters.required).toContain('has_form');
  });
});
