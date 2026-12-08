import { Type, type Schema } from '@google/genai';
import { z } from 'zod';
import type { ToolDef } from '@/server/agent/types';

// Zod validation for the structured `form` param. Stricter than the retired ```form fence
// (which only checked Array.isArray(questions)) — it mirrors the Question union in types.ts.
// The Gemini tool-param Schema below is a permissive superset (the SDK can't express a
// discriminated union); correctness is enforced here, server-side.
// F6: question schemas STRIP unknown keys (Zod's default — note the absence of .strict()) rather
// than hard-rejecting them. A stray flag the model sometimes attaches (e.g. `optional: true`) used
// to fail the whole form; now it's silently dropped. The known fields are still validated, and
// StructuredForm.tsx only reads the typed fields, so a dropped extra is harmless.
const optionSchema = z.object({ value: z.string(), label: z.string(), description: z.string().optional() });
const QuestionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('single_select'), key: z.string().min(1), question: z.string().min(1), options: z.array(optionSchema).min(1) }),
  z.object({ type: z.literal('multi_select'), key: z.string().min(1), question: z.string().min(1), options: z.array(z.object({ value: z.string(), label: z.string() })).min(1), min: z.number().optional(), max: z.number().optional() }),
  z.object({ type: z.literal('number'), key: z.string().min(1), question: z.string().min(1), unit: z.string().optional(), min: z.number().optional(), max: z.number().optional(), step: z.number().optional(), default: z.number().optional() }),
  z.object({ type: z.literal('text'), key: z.string().min(1), question: z.string().min(1), placeholder: z.string().optional(), multiline: z.boolean().optional() }),
  z.object({ type: z.literal('date'), key: z.string().min(1), question: z.string().min(1) }),
  z.object({ type: z.literal('boolean'), key: z.string().min(1), question: z.string().min(1) }),
  z.object({ type: z.literal('photo'), key: z.string().min(1), question: z.string().min(1) }),
]);

export const StructuredFormSchema = z.object({
  prompt: z.string().optional(),
  questions: z.array(QuestionSchema).min(1),
}).strip();

// `has_form` is a required, explicit declaration of intent so a model that announces a form
// in prose can't silently omit it (and can't attach one it claimed it wasn't sending):
// has_form === true ⇒ form present AND non-empty; has_form === false ⇒ no form.
// The mismatch surfaces as a validation error the loop hands back, so the model self-corrects.
export const SendUserMessageInput = z.object({
  text: z.string().min(1),
  has_form: z.boolean(),
  form: StructuredFormSchema.optional(),
}).strict().superRefine((v, ctx) => {
  if (v.has_form && !(v.form != null && v.form.questions.length > 0)) {
    ctx.addIssue({ code: 'custom', path: ['form'], message: 'has_form is true but no form was provided — include the form questions' });
  }
  if (!v.has_form && v.form != null) {
    ctx.addIssue({ code: 'custom', path: ['form'], message: 'has_form is false but a form was provided — set has_form=true to send the form, or omit it' });
  }
});

// Permissive superset Schema: every question field optional except type/key/question;
// Gemini fills it as structured data, the Zod schema above is the real gate.
const formParam: Schema = {
  type: Type.OBJECT,
  description:
    'Optional structured form to ask the user typed questions. Omit for a plain reply. Each question needs type/key/question; pass `options` for single_select/multi_select.',
  required: ['questions'],
  properties: {
    prompt: { type: Type.STRING },
    questions: {
      type: Type.ARRAY,
      minItems: '1',
      items: {
        type: Type.OBJECT,
        properties: {
          type: { type: Type.STRING, enum: ['single_select', 'multi_select', 'number', 'text', 'date', 'boolean', 'photo'] },
          key: { type: Type.STRING },
          question: { type: Type.STRING },
          options: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: { value: { type: Type.STRING }, label: { type: Type.STRING }, description: { type: Type.STRING } },
              required: ['value', 'label'],
            },
          },
          min: { type: Type.NUMBER }, max: { type: Type.NUMBER }, step: { type: Type.NUMBER }, default: { type: Type.NUMBER },
          unit: { type: Type.STRING }, note: { type: Type.STRING }, placeholder: { type: Type.STRING }, multiline: { type: Type.BOOLEAN },
        },
        required: ['type', 'key', 'question'],
      },
    },
  },
};

const parameters: Schema = {
  type: Type.OBJECT,
  properties: {
    text: { type: Type.STRING, description: 'The reply, Polish markdown. May contain #video:<slug> links for fetched videos and #frame:<id> links for analyze_clip highlight frames.' },
    has_form: { type: Type.BOOLEAN, description: 'true if and only if this reply asks the user to fill the structured `form` (which must then be present and non-empty); false for a plain reply.' },
    form: formParam,
  },
  required: ['text', 'has_form'],
};

// The loop intercepts this tool in chat context (it never runs as an ordinary tool —
// a valid call becomes the turn's `final` event). The execute throws as a backstop.
export const sendUserMessageTool: ToolDef = {
  name: 'send_user_message',
  description:
    'Send your reply to the user — the only way to put text on the screen, and it ENDS your turn. Use it once, as your final action. ' +
    'Always set has_form: pass has_form=true plus a non-empty `form` to ask the user typed questions; otherwise has_form=false. Never announce a form in prose without attaching it.',
  parameters,
  async execute() {
    throw new Error('send_user_message is handled by the agent loop, not executed as a tool');
  },
};
